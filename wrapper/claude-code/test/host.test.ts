import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeliveryPolicyController } from "@kaoiro/wrapper-core";
import { createHash } from "node:crypto";
import { readFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RecoveryReporter, readRecoveryCheckpoint } from "@kaoiro/wrapper-core";
import type {
  EffortLevel,
  ModelInfo,
  Options,
  Query,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  AgentHost,
  CONTEXT_NOTICE_THRESHOLD_PERCENT,
  initialStatusExt,
  receiptRootClockPaused,
} from "../src/host.js";
import { hasMachineInputMark } from "../src/machine_input.js";
import type {
  AgentHostOptions,
  SessionLifecycleKind,
  SessionLifecycleTrigger,
} from "../src/host.js";
import { INTER_AGENT_TOOL_FQN, makeStateChange } from "@kaoiro/agent-common";
import {
  REQUEST_COMPACT_TOOL_FQN,
  requestCompactDescriptor,
  RESUME_PROMPT_MAX_BYTES,
} from "../src/request_compact.js";
import type { ProbeOutcome } from "../src/probe-client.js";
import type {
  Envelope,
  ResultPayload,
  WrapperConfig,
} from "@kaoiro/agent-common";
import {
  PENDING_UPLOAD_TTL_MS,
  SharpImageDownsizer,
  setDefaultImageDownsizer,
} from "../src/upload.js";
import { buildChunkPayload } from "./helpers.js";

// Native results carry a run-wide delivery sequence; a live interval only
// accepts a result whose index advanced.
let resultIndexCounter = 0;
const nextResultIndex = (): number => resultIndexCounter++;

const config: WrapperConfig = {
  agent_id: "test.agent",
  persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P",
  server_url: "ws://localhost:4000/wrapper",
};

const sdk0289ModelInfoBytes = readFileSync(
  new URL(
    "./fixtures/claude-agent-sdk-0.3.289-opus-1m.models.json",
    import.meta.url,
  ),
);
const sdk0289ModelInfo = JSON.parse(
  sdk0289ModelInfoBytes.toString("utf8"),
) as ModelInfo[];
const sdk0284OfflineFallbackModelInfoBytes = readFileSync(
  new URL(
    "./fixtures/claude-agent-sdk-0.3.284-offline-fallback.models.json",
    import.meta.url,
  ),
);
const sdk0284OfflineFallbackModelInfo = JSON.parse(
  sdk0284OfflineFallbackModelInfoBytes.toString("utf8"),
) as ModelInfo[];

describe("initialStatusExt", () => {
  it("initial idle に engine と capabilities を stamp する (#104)", () => {
    const initial = makeStateChange(
      config,
      "idle",
      "T",
      {},
      initialStatusExt(),
    );
    expect(initial.ext).toMatchObject({
      engine: "claude-code",
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
        supports_session_reset: true,
        session_reset_modes: ["new", "clear"],
        supports_context_usage: true,
        supports_permission_mode_switch: true,
      },
    });
    expect(
      (initial.ext.models as { value: string }[]).map((m) => m.value),
    ).toEqual(["default"]);
  });
});

describe("explicit engine executable", () => {
  it("passes the launch path to the probe launcher", async () => {
    const probeFn = vi.fn(async () => ({ ok: false, elapsed_ms: 0 }));
    const host = new AgentHost({ ...config, engine_executable: "/engine/claude" }, {
      onState: () => {}, probeFn,
    });
    await host.probeRateLimits();
    expect(probeFn).toHaveBeenCalledWith(expect.objectContaining({
      engineExecutable: "/engine/claude",
    }));
    await host.close();
  });
  it("passes the launch path to the SDK query", async () => {
    let seen: string | undefined;
    const host = new AgentHost({ ...config, engine_executable: "/engine/claude" }, {
      onState: () => {},
      queryFn: makeQueryFn(({ options }) => {
        seen = options.pathToClaudeCodeExecutable;
        return asQuery((async function* () { yield result("success", { result: "ok" }); })());
      }),
    });
    await host.run("hello");
    expect(seen).toBe("/engine/claude");
    await host.close();
  });
});

describe("AgentHost whoami effective projection (#109)", () => {
  it.each([undefined, "", "1", "legacy"])("marks SDK child env and filters CODEX_HOME with inherited marker %s", async marker => {
    let seen: NodeJS.ProcessEnv | undefined;
    const inherited = { CODEX_HOME: "/tmp/fuji464-hostile", FUJI464_KEEP: "yes",
      ...(marker === undefined ? {} : { KAOIRO_AGENT: marker }) };
    const host = new AgentHost(config, {
      onState: () => {},
      queryOptions: { env: inherited },
      queryFn: makeQueryFn(({ options }) => {
        seen = options.env;
        return asQuery((async function* () { yield result("success", { result: "ok" }); })());
      }),
    });
    await host.run("hello");
    expect(seen).toEqual({ FUJI464_KEEP: "yes", KAOIRO_AGENT: "1" });
    expect(inherited.KAOIRO_AGENT).toBe(marker);
    host.close();
  });
  it("model/effort/source と engine-neutral permission を同じ snapshot から返す", () => {
    const host = new AgentHost(
      { ...config, permission_mode: "plan" },
      {
        onState: () => {},
        queryOptions: { model: "claude-opus-4-7", effort: "high" },
        modelSource: "config",
        effortSource: "config",
      },
    );

    expect(host.statusSnapshot()).toMatchObject({
      engine: "claude-code",
      model: "claude-opus-4-7",
      model_source: "config",
      effort: "high",
      effort_source: "config",
      permission_mode: "plan",
      permission: { sandbox: "read-only", approval: "on-request" },
    });
    expect(host.statusSnapshot()).not.toHaveProperty("network_access");
  });

  // phase-28 A2 (#158): 自分の context を whoami で見られるようにする。
  it("context 未取得なら key ごと省略する (absent = unknown)", () => {
    const host = new AgentHost(config, { onState: () => {} });
    expect(host.statusSnapshot()).not.toHaveProperty("context");
  });

  it("getContextUsage 済みなら whoami に context が載る", async () => {
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield result("success", { result: "ok" });
      }
      return asQuery(
        gen(),
        async () => {},
        async () => ({
          totalTokens: 42000,
          maxTokens: 200000,
          percentage: 21,
        }),
      );
    });
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    await host.run();
    expect(host.statusSnapshot()).toMatchObject({
      context: { used_tokens: 42000, max_tokens: 200000, used_percentage: 21 },
    });
  });

  // issue #244: 自分の rate limit を自分で観測できるようにする。list_agents
  // は呼び出し元を除外するので、ここが唯一の自己観測点になる。
  it("rate_limits 未報告なら key ごと省略する (absent = unknown)", () => {
    const host = new AgentHost(config, { onState: () => {} });
    expect(host.statusSnapshot()).not.toHaveProperty("rate_limits");
  });

  it("isolated pre-turn probe updates the idle snapshot with the existing conversion", async () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: (event) => envs.push(event),
      probeFn: async (deps) => {
        expect(deps?.includeUsage).toBe(true);
        return { ok: true, models: [], elapsed_ms: 1, rate_limits: {
          five_hour: { utilization: 12, resets_at: "2026-09-26T02:00:00Z" },
          seven_day: { utilization: 5, resets_at: null },
        } };
      },
      now: () => "T",
    });
    expect(host.statusSnapshot()).not.toHaveProperty("rate_limits");
    await host.probeRateLimits();
    expect(envs).toHaveLength(1);
    expect(envs[0]?.ext.rate_limits).toEqual({
      five_hour: { utilization: 0.12, resets_at: 1790388000 },
      seven_day: { utilization: 0.05 },
    });
    expect(host.statusSnapshot().rate_limits).toEqual(envs[0]?.ext.rate_limits);
  });

  it("idle startup probe seeds model rows even when rate_limits is absent", async () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: (event) => envs.push(event),
      modelSource: "config",
      queryOptions: { model: "sonnet" },
      probeFn: async (deps) => {
        expect(deps?.includeUsage).toBe(true);
        return {
          ok: true,
          models: [
            {
              value: "default",
              display_name: "Default",
              description: "",
              effort_levels: ["low"],
            },
            {
              value: "sonnet",
              display_name: "Sonnet",
              description: "",
              effort_levels: ["low", "high"],
            },
          ],
          elapsed_ms: 1,
        };
      },
    });

    await host.probeRateLimits();
    expect(host.statusExtSnapshot().models).toEqual([
      { value: "default", display_name: "Default", description: "", effort_levels: ["low"] },
      { value: "sonnet", display_name: "Sonnet", description: "", effort_levels: ["low", "high"] },
    ]);
    await expect(host.setEffort("high")).resolves.toBeUndefined();
    expect(host.statusSnapshot()).toMatchObject({ effort: "high" });
    expect(envs.some((event) => event.ext.models !== undefined)).toBe(true);
  });

  it("an empty startup catalog leaves the seed rows and effort unavailable", async () => {
    const host = new AgentHost(config, {
      onState: () => {},
      probeFn: async () => ({ ok: true, models: [], elapsed_ms: 1 }),
    });
    const before = host.statusExtSnapshot().models;
    await host.probeRateLimits();
    expect(host.statusExtSnapshot().models).toEqual(before);
    await expect(host.setEffort("high")).rejects.toThrow(
      "effort_catalog_unavailable",
    );
  });

  it("idle startup probe seeds slash_commands into ext before query is constructed (issue #424)", async () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: (event) => envs.push(event),
      probeFn: async () => ({
        ok: true,
        models: [],
        commands: ["clear", "anthropic-skills:built-in-browser"],
        elapsed_ms: 1,
      }),
    });
    expect(host.statusExtSnapshot()).not.toHaveProperty("slash_commands");
    await host.probeRateLimits();
    expect(host.statusExtSnapshot().slash_commands).toEqual([
      "clear",
      "anthropic-skills:built-in-browser",
    ]);
    expect(envs).toHaveLength(1);
    expect(envs[0]?.ext.slash_commands).toEqual([
      "clear",
      "anthropic-skills:built-in-browser",
    ]);
  });

  it("delayed probe results do not overwrite live Query slash_commands (issue #424)", async () => {
    let resolveTurn!: () => void;
    const turnWait = new Promise<void>((r) => {
      resolveTurn = r;
    });
    let resolveProbe!: (outcome: ProbeOutcome) => void;
    const probePromise = new Promise<ProbeOutcome>((res) => {
      resolveProbe = res;
    });
    const host = new AgentHost(config, {
      onState: () => {},
      probeFn: () => probePromise,
      queryFn: makeQueryFn(() => {
        async function* gen(): AsyncGenerator<SDKMessage, void> {
          yield {
            type: "system",
            subtype: "init",
            slash_commands: ["live-cmd"],
          } as unknown as SDKMessage;
          await turnWait;
          yield {
            type: "assistant",
            message: { content: [{ type: "text", text: "working" }] },
          } as unknown as SDKMessage;
          yield {
            type: "result",
            subtype: "success",
            result_index: nextResultIndex(),
            result: "done",
          } as unknown as SDKMessage;
        }
        return asQuery(gen());
      }),
    });
    const probeWait = host.probeRateLimits();
    const runWait = host.run("prompt");

    await vi.waitFor(() => {
      expect(host.statusExtSnapshot().slash_commands).toEqual(["live-cmd"]);
    });

    resolveProbe({
      ok: true,
      models: [],
      commands: ["stale-probe-cmd"],
      elapsed_ms: 1,
    });
    await probeWait;

    expect(host.statusExtSnapshot().slash_commands).toEqual(["live-cmd"]);

    resolveTurn();
    await runWait;
  });

  it("probe failure leaves slash_commands absent until live Query arrives (issue #424)", async () => {
    const host = new AgentHost(config, {
      onState: () => {},
      probeFn: async () => ({ ok: false, reason: "cli_error", elapsed_ms: 1 }),
    });
    await host.probeRateLimits();
    expect(host.statusExtSnapshot()).not.toHaveProperty("slash_commands");
  });

  it("a successful startup probe with only the default row does not authorize effort selection", async () => {
    const host = new AgentHost(config, {
      onState: () => {},
      probeFn: async () => ({
        ok: true,
        models: [
          {
            value: "default",
            display_name: "Default",
            description: "",
            effort_levels: ["low", "medium", "high"],
          },
        ],
        elapsed_ms: 1,
      }),
    });

    await host.probeRateLimits();
    await expect(host.setEffort("high")).rejects.toThrow(
      "effort_catalog_unavailable",
    );
  });

  it("startup probe still seeds models after a native rate-limit event", async () => {
    const nativeEventSeen = deferred<void>();
    const releaseQuery = deferred<void>();
    const probeStarted = deferred<void>();
    const releaseProbe = deferred<void>();
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn: makeQueryFn(() =>
        asQuery((async function* () {
          yield msg({
            type: "rate_limit_event",
            rate_limit_info: {
              status: "allowed",
              rateLimitType: "seven_day",
              utilization: 0.31,
              resetsAt: 1790908233,
            },
          });
          nativeEventSeen.resolve();
          await releaseQuery.promise;
        })()),
      ),
      probeFn: async () => {
        probeStarted.resolve();
        await releaseProbe.promise;
        return {
          ok: true,
          models: [
            {
              value: "default",
              display_name: "Default",
              description: "",
              effort_levels: ["low"],
            },
            {
              value: "sonnet",
              display_name: "Sonnet",
              description: "",
              effort_levels: ["low", "high"],
            },
          ],
          elapsed_ms: 1,
          rate_limits: {
            seven_day: { utilization: 0.07, resets_at: "2026-10-02T02:30:33Z" },
          },
        };
      },
    });

    const running = host.run();
    await nativeEventSeen.promise;
    await vi.waitFor(() =>
      expect(host.statusSnapshot().rate_limits?.seven_day?.utilization).toBe(0.31),
    );
    const probe = host.probeRateLimits();
    await probeStarted.promise;
    releaseProbe.resolve();
    await probe;
    expect((host.statusExtSnapshot().models as { value: string }[]).map((model) => model.value)).toContain("sonnet");
    expect(host.statusSnapshot().rate_limits?.seven_day?.utilization).toBe(0.31);
    releaseQuery.resolve();
    await running;
  });

  it("a source-free pre-turn probe leaves the field absent", async () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: (event) => envs.push(event),
      probeFn: async () => ({ ok: true, models: [], elapsed_ms: 1 }),
    });
    await host.probeRateLimits();
    expect(envs).toEqual([]);
    expect(host.statusSnapshot()).not.toHaveProperty("rate_limits");
  });

  it("passes host close to the optional startup probe", async () => {
    let signal: AbortSignal | undefined;
    const host = new AgentHost(config, {
      onState: () => {},
      probeFn: async (deps) => { signal = deps?.signal; return { ok: false, elapsed_ms: 0 }; },
    });
    await host.probeRateLimits();
    expect(signal?.aborted).toBe(false);
    host.close();
    expect(signal?.aborted).toBe(true);
  });

  it("a late probe cannot replace a native rate-limit event", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn: makeQueryFn(() => asQuery((async function* () {
        yield msg({ type: "rate_limit_event", rate_limit_info: {
          status: "allowed", rateLimitType: "seven_day", utilization: 0.31,
          resetsAt: 1790908233,
        } });
        await gate;
      })())),
      probeFn: async () => ({ ok: true, models: [], elapsed_ms: 1,
        rate_limits: { seven_day: { utilization: 7, resets_at: "2026-10-02T02:30:33Z" } },
      }),
    });
    const running = host.run();
    await vi.waitFor(() => expect(host.statusSnapshot().rate_limits?.seven_day?.utilization).toBe(0.31));
    await host.probeRateLimits();
    expect(host.statusSnapshot().rate_limits?.seven_day?.utilization).toBe(0.31);
    release();
    await running;
  });

  it("whoami の rate_limits は host が stamp する ext.rate_limits と同一値になる", () => {
    // 「同形」ではなく「同値」を固定する。両者が別経路で組み立てられるように
    // なった瞬間に、自己観測と peer 観測が食い違っても誰も気づかなくなる。
    const envs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn: scriptedQuery([
        msg({
          type: "rate_limit_event",
          rate_limit_info: {
            status: "allowed",
            rateLimitType: "seven_day",
            utilization: 0.17,
            resetsAt: 1787456530,
          },
        }),
        assistant([{ type: "text", text: "hi" }]),
      ]),
      now: () => "T",
    });

    return host.run().then(() => {
      const stamped = envs.find((e) => e.ext.rate_limits !== undefined);
      expect(stamped).toBeDefined();
      expect(host.statusSnapshot().rate_limits).toEqual(
        stamped?.ext.rate_limits,
      );
      expect(host.statusSnapshot()).toMatchObject({
        rate_limits: {
          seven_day: {
            status: "allowed",
            utilization: 0.17,
            resets_at: 1787456530,
          },
        },
      });
    });
  });
});

// The host reads only a few SDK fields; build minimal shapes and cast.
const msg = (shape: unknown): SDKMessage => shape as SDKMessage;
const system = (): SDKMessage => msg({ type: "system", subtype: "init" });
const assistant = (content: unknown, error?: string): SDKMessage =>
  msg({ type: "assistant", message: { content }, error });
const user = (content: unknown): SDKMessage =>
  msg({ type: "user", message: { content } });
const result = (
  subtype: string,
  extra: Record<string, unknown> = {},
): SDKMessage => msg({ type: "result", result_index: nextResultIndex(), subtype, ...extra });

type QueryFn = NonNullable<AgentHostOptions["queryFn"]>;
type QueryArgs = { prompt: AsyncIterable<SDKUserMessage>; options: Options };

/** Wraps an async generator into a Query. interrupt / getContextUsage are the
 *  control methods most tests exercise; `extra` injects the rest (setModel,
 *  applyFlagSettings, supportedModels — #54). */
/** The SDK stamps a session_id on every message. Scripted results that omit
 * it take the latest session the script announced, or "s" before any. */
async function* stampResultSession(
  gen: AsyncGenerator<SDKMessage, void>,
): AsyncGenerator<SDKMessage, void> {
  let session = "s";
  for await (const message of gen) {
    const id = (message as { session_id?: unknown }).session_id;
    if (typeof id === "string" && id !== "") session = id;
    yield message.type === "result" && (id === undefined || id === "")
      ? ({ ...message, session_id: session } as SDKMessage)
      : message;
  }
}

function asQuery(
  gen: AsyncGenerator<SDKMessage, void>,
  interrupt: () => Promise<void> = async () => {},
  getContextUsage?: () => Promise<unknown>,
  extra?: Record<string, unknown>,
): Query {
  const controls: Record<string, unknown> = { interrupt, ...extra };
  if (getContextUsage) controls.getContextUsage = getContextUsage;
  return Object.assign(stampResultSession(gen), controls) as unknown as Query;
}

/** Wraps a per-test query implementation as a QueryFn — the one cast site
 *  (the local QueryArgs shape does not exactly match the SDK signature). */
function makeQueryFn(fn: (args: QueryArgs) => Query): QueryFn {
  return fn as unknown as QueryFn;
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function signalQueue(): { wait: () => Promise<void>; signal: () => void } {
  const waiters: Array<() => void> = [];
  let available = 0;
  return {
    wait: () => {
      if (available > 0) {
        available -= 1;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => waiters.push(resolve));
    },
    signal: () => {
      const waiter = waiters.shift();
      if (waiter) waiter();
      else available += 1;
    },
  };
}

async function expectPendingThroughReadyMicrotasks(
  promise: Promise<unknown>,
): Promise<void> {
  let resolved = false;
  void promise.then(() => {
    resolved = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(resolved).toBe(false);
}

describe("host test synchronization helpers", () => {
  it("ready microtask chain の早過ぎる解放を検出する", async () => {
    const resolvesAfterTwoMicrotasks = new Promise<void>((resolve) => {
      queueMicrotask(() => queueMicrotask(resolve));
    });

    await expect(
      expectPendingThroughReadyMicrotasks(resolvesAfterTwoMicrotasks),
    ).rejects.toThrow();
  });
});

/** queryFn that yields a fixed message list, ignoring the input prompt. */
/** A two-row catalog as ext.models carries it; `levels` are sonnet's. */
function sonnetCatalogRows(
  levels: string[],
): NonNullable<WrapperConfig["claude_engine_catalog"]> {
  return [
    { value: "default", display_name: "Default", description: "" },
    { value: "sonnet", display_name: "Sonnet", description: "", effort_levels: levels },
  ];
}

/** The same catalog as the SDK's supportedModels() reports it. */
function sonnetModelInfos(levels: string[]): ModelInfo[] {
  return [
    { value: "default", displayName: "Default", description: "" } as ModelInfo,
    {
      value: "sonnet",
      displayName: "Sonnet",
      description: "",
      supportedEffortLevels: levels,
    } as ModelInfo,
  ];
}

function scriptedQuery(messages: SDKMessage[]): QueryFn {
  return makeQueryFn(() => {
    async function* gen(): AsyncGenerator<SDKMessage, void> {
      for (const m of messages) yield m;
    }
    return asQuery(gen());
  });
}

describe("compaction marker", () => {
  it.each(["boundary", "failed", "reset", "session", "result", "eof",
    "close", "fail-stop"])("publishes omission at %s without a context reading", async end => {
    const states: Envelope[] = [];
    let host!: AgentHost;
    const queryFn = makeQueryFn(() => asQuery((async function* () {
      yield msg({ type: "system", subtype: "init", session_id: "s" });
      yield msg({ type: "system", subtype: "status", status: "compacting" });
      expect(host.statusExtSnapshot().compacting).toBe(true);
      const n = states.length;
      yield msg({ type: "system", subtype: "status", status: "compacting" });
      expect(states).toHaveLength(n);
      yield msg({ type: "system", subtype: "status", compact_result: "success" });
      expect(host.statusExtSnapshot().compacting).toBe(true);
      if (end === "boundary") yield msg({ type: "system", subtype: "compact_boundary" });
      if (end === "failed") yield msg({ type: "system", subtype: "status", compact_result: "failed" });
      if (end === "reset") yield msg({ type: "conversation_reset" });
      if (end === "session") yield msg({ type: "system", subtype: "init", session_id: "new" });
      if (end === "result") yield result("success", { result: "done" });
      if (end === "close") await host.close();
      if (end === "fail-stop") host.failStopForWatchdogAttributionUnknown();
      if (end === "close" || end === "fail-stop") {
        yield msg({ type: "system", subtype: "status", status: "compacting" });
      }
      if (end !== "eof") expect(states.at(-1)?.ext).not.toHaveProperty("compacting");
    })()));
    host = new AgentHost(config, { onState: e => states.push(e), queryFn });
    try {
      await host.run();
      expect(states.some(e => e.ext?.compacting === true)).toBe(true);
      expect(states.at(-1)?.ext).not.toHaveProperty("compacting");
      expect(host.statusExtSnapshot()).not.toHaveProperty("compacting");
    } finally { await host.close(); }
  });
});

describe("AgentHost — query injection", () => {
  it("onState で1ターンの状態遷移を辿る", async () => {
    const states: string[] = [];
    const host = new AgentHost(config, {
      onState: (e) => states.push(e.state),
      queryFn: scriptedQuery([
        system(),
        assistant([{ type: "text", text: "hi" }]),
        assistant([{ type: "tool_use", id: "tu_1", name: "Read", input: {} }]),
        user([{ type: "tool_result", tool_use_id: "tu_1", content: "ok" }]),
        result("success", { result: "done" }),
      ]),
      now: () => "T",
    });
    await host.run();
    expect(states).toEqual([
      "idle",
      "thinking",
      "tool_running",
      "thinking",
      "done",
      "waiting_input",
    ]);
  });

  it("onLog で tool_use_id (#40) と ext.cost (#8) を中継する", async () => {
    const logs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onLog: (e) => logs.push(e),
      queryFn: scriptedQuery([
        assistant([
          { type: "tool_use", id: "tu_1", name: "Read", input: { path: "a" } },
        ]),
        user([{ type: "tool_result", tool_use_id: "tu_1", content: "ok" }]),
        result("success", { result: "done!", total_cost_usd: 0.0123 }),
      ]),
      now: () => "T",
    });
    await host.run();

    const toolUse = logs.find((l) => l.payload.kind === "tool_use");
    expect(toolUse?.payload).toMatchObject({
      kind: "tool_use",
      tool_name: "Read",
      tool_use_id: "tu_1",
      input: { path: "a" },
    });

    // tool_name is backfilled from the tool_use map, keyed by tool_use_id.
    const toolResult = logs.find((l) => l.payload.kind === "tool_result");
    expect(toolResult?.payload).toMatchObject({
      kind: "tool_result",
      tool_name: "Read",
      tool_use_id: "tu_1",
      output: "ok",
    });

    const res = logs.find((l) => l.type === "result");
    expect(res?.ext).toEqual({ cost: 0.0123 });
    expect(res?.payload).toMatchObject({ text: "done!" });
  });

  // phase-28 A1 (#158). Message order mirrors Track S's measurement.
  it("compact の一連イベントを kind=system の log として中継する", async () => {
    const logs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onLog: (e) => logs.push(e),
      queryFn: scriptedQuery([
        msg({ type: "system", subtype: "status", status: "compacting" }),
        msg({
          type: "system",
          subtype: "status",
          status: null,
          compact_result: "success",
        }),
        msg({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: {
            trigger: "auto",
            pre_tokens: 180000,
            post_tokens: 9000,
          },
        }),
        msg({ type: "conversation_reset", new_conversation_id: "c-2" }),
        result("success", { result: "" }),
      ]),
      now: () => "T",
    });
    await host.run();

    // compact_result=success は boundary と重複するので中継しない。
    expect(
      logs
        .filter((l) => l.payload.kind === "system")
        .map((l) => l.payload.text),
    ).toEqual([
      "コンテキストを圧縮しています…",
      "自動コンテキスト圧縮が完了しました (前 180000 tokens → 後 9000 tokens)",
      "会話がリセットされました (c-2)",
    ]);
  });

  it("compact_boundary は context refresh を kick する (#158)", async () => {
    const getContextUsage = vi.fn(async () => ({
      totalTokens: 9000,
      maxTokens: 200000,
      percentage: 5,
    }));
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "manual", pre_tokens: 22315 },
        });
      }
      return asQuery(gen(), async () => {}, getContextUsage);
    });
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    await host.run();
    // Track S: 直後値は減少を反映しないので、これは meter の eventual な
    // 更新のための kick。呼ばれること自体を pin する。
    expect(getContextUsage).toHaveBeenCalled();
  });

  // 藤 review MF1: boundary / reset は context epoch の確定境界。generation を
  // 上げないと、境界前から in-flight の応答が境界後に landing して圧縮前の値が
  // 残る。setModel と同じ invalidate を踏むことを pin する。
  it("compact_boundary は取得済み context を retract する (MF1)", async () => {
    const envs: Envelope[] = [];
    const prePublished = deferred<void>();
    const pre = { totalTokens: 180000, maxTokens: 200000, percentage: 90 };
    let call = 0;
    // 境界後の refresh は決着させない — 「次の計測が成功するまで absent」を
    // 決定論的に観測するため。
    const getContextUsage = vi.fn(async () => {
      call += 1;
      if (call === 1) return pre;
      await new Promise(() => {});
      return pre;
    });
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield result("success", { result: "ok" });
        await prePublished.promise;
        yield msg({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "auto", pre_tokens: 180000 },
        });
      }
      return asQuery(gen(), async () => {}, getContextUsage);
    });
    const host = new AgentHost(config, {
      onState: (e) => {
        envs.push(e);
        if (
          (e.ext as { context?: { used_tokens?: number } }).context
            ?.used_tokens === 180000
        ) {
          prePublished.resolve();
        }
      },
      queryFn,
      now: () => "T",
    });
    await host.run();
    const ctxOf = (e: Envelope) =>
      (e.ext as { context?: { used_tokens?: number } }).context;
    // 境界前は圧縮前の値が載り、境界を跨いだ最後の envelope では消えている。
    expect(envs.some((e) => ctxOf(e)?.used_tokens === 180000)).toBe(true);
    expect(ctxOf(envs.at(-1) as Envelope)).toBeUndefined();
  });

  it("境界前 inflight の応答は epoch 不一致で採用しない (MF1)", async () => {
    const stale = { totalTokens: 180000, maxTokens: 200000, percentage: 90 };
    const fresh = { totalTokens: 500, maxTokens: 200000, percentage: 0 };
    const preRefreshStarted = deferred<void>();
    const freshPublished = deferred<void>();
    const envs: Envelope[] = [];
    let releaseStale: () => void = () => {};
    const stalePending = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    let call = 0;
    const getContextUsage = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        // 境界前に発火した refresh。境界を跨いでから resolve させる。
        preRefreshStarted.resolve();
        await stalePending;
        return stale;
      }
      return fresh;
    });
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield result("success", { result: "ok" });
        await preRefreshStarted.promise;
        yield msg({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "manual", pre_tokens: 180000 },
        });
        releaseStale();
        await freshPublished.promise;
      }
      return asQuery(gen(), async () => {}, getContextUsage);
    });
    const host = new AgentHost(config, {
      onState: (e) => {
        envs.push(e);
        if (
          (e.ext as { context?: { used_tokens?: number } }).context
            ?.used_tokens === 500
        ) {
          freshPublished.resolve();
        }
      },
      queryFn,
      now: () => "T",
    });
    await host.run();
    expect(getContextUsage.mock.calls.length).toBeGreaterThanOrEqual(2);
    // 圧縮前の epoch で測った値は、境界後に届いても採用されない。
    expect(
      envs.some(
        (e) =>
          (e.ext as { context?: { used_tokens?: number } }).context
            ?.used_tokens === 180000,
      ),
    ).toBe(false);
    expect(
      envs.some(
        (e) =>
          (e.ext as { context?: { used_tokens?: number } }).context
            ?.used_tokens === 500,
      ),
    ).toBe(true);
  });

  it("conversation_reset も context epoch を切る (MF1)", async () => {
    const envs: Envelope[] = [];
    const prePublished = deferred<void>();
    const pre = { totalTokens: 50000, maxTokens: 200000, percentage: 25 };
    let call = 0;
    const getContextUsage = vi.fn(async () => {
      call += 1;
      if (call === 1) return pre;
      await new Promise(() => {});
      return pre;
    });
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield result("success", { result: "ok" });
        await prePublished.promise;
        yield msg({ type: "conversation_reset", new_conversation_id: "c-3" });
      }
      return asQuery(gen(), async () => {}, getContextUsage);
    });
    const host = new AgentHost(config, {
      onState: (e) => {
        envs.push(e);
        if (
          (e.ext as { context?: { used_tokens?: number } }).context
            ?.used_tokens === 50000
        ) {
          prePublished.resolve();
        }
      },
      queryFn,
      now: () => "T",
    });
    await host.run();
    const ctxOf = (e: Envelope) =>
      (e.ext as { context?: { used_tokens?: number } }).context;
    // reset 前には載っていた値が、reset 後の envelope では消えている。
    expect(envs.some((e) => ctxOf(e)?.used_tokens === 50000)).toBe(true);
    expect(ctxOf(envs.at(-1) as Envelope)).toBeUndefined();
  });

  // phase-28 B1 (#158 P3): 閾値超過を epoch あたり 1 回だけ agent へ通知する。
  // 注入は instruction queue 経由なので、SDK には user turn として現れる。
  function contextQueryFn(
    usages: { totalTokens: number; maxTokens: number; percentage: number }[],
    script: (sync: {
      refresh: () => Promise<void>;
      injection: () => Promise<void>;
    }) => AsyncGenerator<SDKMessage, void>,
    beforeUsage?: () => Promise<void>,
    beforeInjection?: () => Promise<void>,
  ): { queryFn: QueryFn; injected: string[]; uuids: unknown[] } {
    const injected: string[] = [], uuids: unknown[] = [];
    const refreshes = signalQueue();
    const injections = signalQueue();
    let call = 0;
    const queryFn = makeQueryFn((args: QueryArgs) => {
      // Drain the input stream so queued turns (the B1 notice among them)
      // are observable — the host only injects, it never renders.
      void (async () => {
        for await (const turn of args.prompt) {
          const content = turn.message.content;
          if (typeof content === "string") {
            if (content.startsWith("[kaoiro] Context")) {
              await beforeInjection?.();
            }
            injected.push(content); uuids.push(turn.uuid);
            if (content.startsWith("[kaoiro] Context")) injections.signal();
          }
        }
      })();
      return asQuery(
        script({ refresh: refreshes.wait, injection: injections.wait }),
        async () => {},
        async () => {
          await beforeUsage?.();
          const usage = usages[Math.min(call++, usages.length - 1)];
          return new Promise((resolve) => {
            queueMicrotask(() => {
              resolve(usage);
              // `await` resumes the host before this second microtask, so the
              // signal represents the completed refresh, not getter entry.
              queueMicrotask(refreshes.signal);
            });
          });
        },
      );
    });
    return { queryFn, injected, uuids };
  }

  it("context refresh の latch は getter の settle 前に開かない (#210)", async () => {
    const getterMaySettle = deferred<void>();
    const refreshWaiterReady = deferred<void>();
    const mayAwaitLatch = deferred<void>();
    const observedAfterLatch = deferred<void>();
    const { queryFn } = contextQueryFn(
      [{ totalTokens: 120000, maxTokens: 200000, percentage: 60 }],
      async function* (sync) {
        yield result("success", { result: "ok" });
        refreshWaiterReady.resolve();
        await mayAwaitLatch.promise;
        await sync.refresh();
        observedAfterLatch.resolve();
      },
      () => getterMaySettle.promise,
    );
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });

    const done = host.run();
    await refreshWaiterReady.promise;
    mayAwaitLatch.resolve();
    for (let checkpoint = 0; checkpoint < 4; checkpoint += 1) {
      await expectPendingThroughReadyMicrotasks(observedAfterLatch.promise);
    }
    getterMaySettle.resolve();
    await done;

    await observedAfterLatch.promise;
  });

  it("context injection の latch は prompt への記録前に開かない (#210)", async () => {
    const injectionMaySettle = deferred<void>();
    const injectionWaiterReady = deferred<void>();
    const mayAwaitLatch = deferred<void>();
    const observedAfterLatch = deferred<void>();
    const { queryFn } = contextQueryFn(
      [{ totalTokens: 120000, maxTokens: 200000, percentage: 60 }],
      async function* (sync) {
        yield result("success", { result: "ok" });
        await sync.refresh();
        injectionWaiterReady.resolve();
        await mayAwaitLatch.promise;
        await sync.injection();
        observedAfterLatch.resolve();
      },
      undefined,
      () => injectionMaySettle.promise,
    );
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });

    const done = host.run();
    await injectionWaiterReady.promise;
    mayAwaitLatch.resolve();
    for (let checkpoint = 0; checkpoint < 4; checkpoint += 1) {
      await expectPendingThroughReadyMicrotasks(observedAfterLatch.promise);
    }
    injectionMaySettle.resolve();
    await done;

    await observedAfterLatch.promise;
  });

  it("閾値超過で raw 窓比と作業予算比を 1 回だけ注入する (B1/#254)", async () => {
    const { queryFn, injected } = contextQueryFn(
      [
        { totalTokens: 150000, maxTokens: 200000, percentage: 75 },
        { totalTokens: 160000, maxTokens: 200000, percentage: 80 },
      ],
      async function* (sync) {
        yield result("success", { result: "1" });
        await sync.refresh();
        await sync.injection();
        yield result("success", { result: "2" });
        await sync.refresh();
      },
    );
    const host = new AgentHost(
      { ...config, context_work_budget_percent: 50 },
      {
        onState: () => {},
        queryFn,
        now: () => "T",
      },
    );
    await host.run();
    // 2 回目の refresh (80%) では再送しない — epoch あたり 1 回。
    const notices = injected.filter((t) => t.startsWith("[kaoiro] Context"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(
      "raw context window: 75% (150000/200000 tokens)",
    );
    expect(notices[0]).toContain("work budget: 150% (150000/100000 tokens)");
    expect(notices[0]).toContain("request_compact");
    // 切迫を煽らない文言であること (P3)。
    expect(notices[0]).toContain("There is no need to act now");
  });

  it("閾値未満では注入しない (B1)", async () => {
    const { queryFn, injected } = contextQueryFn(
      [{ totalTokens: 100000, maxTokens: 200000, percentage: 50 }],
      async function* (sync) {
        yield result("success", { result: "1" });
        await sync.refresh();
      },
    );
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    await host.run();
    expect(injected.filter((t) => t.startsWith("[kaoiro] Context"))).toEqual(
      [],
    );
  });

  it("TC-1: used_percentage=60 で context notice を1回送る", async () => {
    const { queryFn, injected, uuids } = contextQueryFn(
      [{ totalTokens: 120000, maxTokens: 200000, percentage: 60 }],
      async function* (sync) {
        yield result("success", { result: "ok" });
        await sync.refresh();
        await sync.injection();
      },
    );
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });

    await host.run();

    expect(
      injected.filter((t) => t.startsWith("[kaoiro] Context")),
    ).toHaveLength(1);
    expect(uuids.map(hasMachineInputMark)).toEqual([true]);
  });

  it("TC-2: used_percentage=59 では context notice を送らない", async () => {
    const { queryFn, injected } = contextQueryFn(
      [{ totalTokens: 118000, maxTokens: 200000, percentage: 59 }],
      async function* (sync) {
        yield result("success", { result: "ok" });
        await sync.refresh();
      },
    );
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });

    await host.run();

    expect(injected.filter((t) => t.startsWith("[kaoiro] Context"))).toEqual(
      [],
    );
  });

  it("TC-3: notice threshold 定数参照の値で通知する", async () => {
    const threshold = CONTEXT_NOTICE_THRESHOLD_PERCENT;
    const { queryFn, injected } = contextQueryFn(
      [{ totalTokens: threshold, maxTokens: threshold, percentage: threshold }],
      async function* (sync) {
        yield result("success", { result: "ok" });
        await sync.refresh();
        await sync.injection();
      },
    );
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });

    await host.run();

    expect(
      injected.filter((t) => t.startsWith("[kaoiro] Context")),
    ).toHaveLength(1);
  });

  // BR MF1 (a): 境界直後の `getContextUsage()` は圧縮前の総量を返し得る
  // (Track S 実測)。その値で 2 通目を出すと、たった今 compact した使用量に
  // ついてもう一度警告することになる。**この 3 本は元々「境界直後の 78%
  // で 2 通目が出る」を期待していた旧テストの置き換えであり、旧版は誤動作
  // の方を pin していた** (BR MF1)。
  it("境界直後の stale な reading では 2 通目を出さない (MF1-a)", async () => {
    const { queryFn, injected } = contextQueryFn(
      [
        { totalTokens: 150000, maxTokens: 200000, percentage: 75 },
        // 境界を跨いでも SDK がまだ返してくる圧縮前の値。閾値超えだが、
        // 新 epoch の実態を表していないので通知の根拠にならない。
        { totalTokens: 155000, maxTokens: 200000, percentage: 78 },
      ],
      async function* (sync) {
        yield result("success", { result: "1" });
        await sync.refresh();
        await sync.injection();
        yield msg({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "manual", pre_tokens: 150000 },
        });
        await sync.refresh();
      },
    );
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    await host.run();
    const notices = injected.filter((t) => t.startsWith("[kaoiro] Context"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("75%");
    expect(notices.some((t) => t.includes("78%"))).toBe(false);
  });

  // BR MF1-R 反例 1: 直前 epoch に成功 reading が無くても、境界直後の
  // reading が stale high である可能性は消えない。「比較対象が無いから
  // 確定扱い」にすると、そこで誤通知できてしまう。
  it("直前 epoch に reading が無くても境界直後の stale では通知しない (MF1-R)", async () => {
    const { queryFn, injected } = contextQueryFn(
      // この epoch で取れる唯一の reading。閾値超えだが圧縮前の値。
      [{ totalTokens: 155000, maxTokens: 200000, percentage: 78 }],
      async function* (sync) {
        // result より先に境界が来る = 直前 epoch の cached reading が無い。
        yield msg({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "manual", pre_tokens: 150000 },
        });
        await sync.refresh();
      },
    );
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    await host.run();
    expect(injected.filter((t) => t.startsWith("[kaoiro] Context"))).toEqual(
      [],
    );
  });

  // BR MF1-R 反例 2: 観測は離散なので、境界後の reading が一度も
  // `atOrBelow` を下回らない列は普通に成立する (大きな turn が挟まる等)。
  // 大小比較だけを確定条件にすると、その epoch の正当な通知が永久に
  // 出なくなる。readings 上限がその liveness を担保する。
  it("観測列が終始 atOrBelow を上回っても永久 mute にしない (MF1-R)", async () => {
    const { queryFn, injected } = contextQueryFn(
      [
        { totalTokens: 150000, maxTokens: 200000, percentage: 75 },
        // 以降すべて pre_tokens 以上のまま推移する。
        { totalTokens: 155000, maxTokens: 200000, percentage: 78 },
        { totalTokens: 158000, maxTokens: 200000, percentage: 79 },
        { totalTokens: 160000, maxTokens: 200000, percentage: 80 },
      ],
      async function* (sync) {
        yield result("success", { result: "1" });
        await sync.refresh();
        await sync.injection();
        yield msg({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "manual", pre_tokens: 150000 },
        });
        await sync.refresh();
        yield result("success", { result: "2" });
        await sync.refresh();
        yield result("success", { result: "3" });
        await sync.refresh();
        await sync.injection();
      },
    );
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    await host.run();
    const notices = injected.filter((t) => t.startsWith("[kaoiro] Context"));
    expect(notices).toHaveLength(2);
    expect(notices[0]).toContain("75%");
    // 3 回目の reading で allowance を使い切り、そこで通知が復活する。
    expect(notices[1]).toContain("80%");
  });

  // BR MF1-R2: settle counter は「値が変化した reading」ではなく
  // 「計測回数」でなければならない。圧縮しても使用量が同じ高い値に
  // 貼り付いたままの列では、equality dedup が先に効くと counter が
  // 一度も進まず liveness bound が成立しない。
  it("同値の reading でも settle counter は進む (MF1-R2)", async () => {
    const { queryFn, injected } = contextQueryFn(
      [
        // 境界後、まったく同じ high 値が 3 回返る。
        { totalTokens: 155000, maxTokens: 200000, percentage: 78 },
      ],
      async function* (sync) {
        yield msg({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "manual", pre_tokens: 150000 },
        });
        await sync.refresh();
        yield result("success", { result: "1" });
        await sync.refresh();
        yield result("success", { result: "2" });
        await sync.refresh();
        await sync.injection();
      },
    );
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    await host.run();
    const notices = injected.filter((t) => t.startsWith("[kaoiro] Context"));
    // 1・2 回目は未確定で無通知、3 回目で allowance を使い切り 1 通出る。
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("78%");
  });

  // BR MF1-R: post_tokens が報告された境界では、それが新 epoch の
  // 権威ある基準になる。allowance を使い切るまで待たずに 1 回目の
  // reading で確定する。
  it("post_tokens があれば最初の reading で確定する (MF1-R)", async () => {
    const { queryFn, injected } = contextQueryFn(
      [
        { totalTokens: 150000, maxTokens: 200000, percentage: 75 },
        { totalTokens: 9000, maxTokens: 200000, percentage: 5 },
        { totalTokens: 145000, maxTokens: 200000, percentage: 72 },
      ],
      async function* (sync) {
        yield result("success", { result: "1" });
        await sync.refresh();
        await sync.injection();
        yield msg({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: {
            trigger: "manual",
            pre_tokens: 150000,
            post_tokens: 9000,
          },
        });
        await sync.refresh();
        yield result("success", { result: "2" });
        await sync.refresh();
        await sync.injection();
      },
    );
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    await host.run();
    const notices = injected.filter((t) => t.startsWith("[kaoiro] Context"));
    expect(notices).toHaveLength(2);
    expect(notices[1]).toContain("72%");
  });

  // BR MF1 (b): 圧縮が見えた reading を観測して初めて新 epoch の判定を
  // 再開し、そこから改めて閾値を跨いだときだけ 1 通出す。
  it("信頼できる post 値の後に閾値を跨いだときだけ次の 1 通を出す (MF1-b)", async () => {
    const { queryFn, injected } = contextQueryFn(
      [
        { totalTokens: 150000, maxTokens: 200000, percentage: 75 },
        { totalTokens: 155000, maxTokens: 200000, percentage: 78 }, // stale
        { totalTokens: 20000, maxTokens: 200000, percentage: 10 }, // 圧縮確認
        { totalTokens: 146000, maxTokens: 200000, percentage: 73 }, // 再超過
      ],
      async function* (sync) {
        yield result("success", { result: "1" });
        await sync.refresh();
        await sync.injection();
        yield msg({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "manual", pre_tokens: 150000 },
        });
        await sync.refresh();
        yield result("success", { result: "2" });
        await sync.refresh();
        yield result("success", { result: "3" });
        await sync.refresh();
        await sync.injection();
      },
    );
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    await host.run();
    const notices = injected.filter((t) => t.startsWith("[kaoiro] Context"));
    expect(notices).toHaveLength(2);
    expect(notices[0]).toContain("75%");
    expect(notices[1]).toContain("73%");
  });

  // BR MF1 (c): compact が予約され境界が来た epoch の通知は、queue で
  // 順番待ちしている間に無効になる。後追いで注入してはいけない。
  it("epoch が変わった後の通知は queue から破棄する (MF1-c / MF2)", async () => {
    let releaseGate!: () => void;
    const queueSettled = deferred<void>();
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const { queryFn, injected } = contextQueryFn(
      [
        { totalTokens: 150000, maxTokens: 200000, percentage: 75 },
        { totalTokens: 20000, maxTokens: 200000, percentage: 10 },
      ],
      async function* (sync) {
        yield result("success", { result: "1" });
        await sync.refresh();
        yield msg({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "manual", pre_tokens: 150000 },
        });
        await sync.refresh();
        // 境界が確定してから初めて queue を流す。
        releaseGate();
        await queueSettled.promise;
      },
    );
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
      enqueueInjection: async (task) => {
        await gate;
        try {
          await task();
        } finally {
          queueSettled.resolve();
        }
      },
    });
    await host.run();
    expect(injected.filter((t) => t.startsWith("[kaoiro] Context"))).toEqual(
      [],
    );
  });

  // BR MF2: 通知は operator instruction と同じ直列化に乗る。先に積まれた
  // 遅い send を追い越して SDK 入力ストリームへ出てはいけない。
  it("先行する遅い send を追い越さない (MF2)", async () => {
    let host!: AgentHost;
    const priorStarted = deferred<void>();
    const releasePrior = deferred<void>();
    let chain: Promise<void> = Promise.resolve();
    const enqueueInjection = (task: () => Promise<void>): Promise<void> => {
      const queued = chain.then(task);
      chain = queued.catch(() => {});
      return queued;
    };
    const injected: string[] = [];
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        // Drive a terminal result for EACH input. This matters after #236:
        // the host intentionally refuses to yield the next input before the
        // current turn's result, so a fake stream that only consumes input
        // without ever ending a turn would be an invalid test model.
        for await (const turn of args.prompt) {
          const content = turn.message.content;
          injected.push(typeof content === "string" ? content : "");
          yield result("success", { result: "ok" });
          if (injected.length === 2) return;
        }
      }
      return asQuery(
        gen(),
        async () => {},
        async () => ({
          totalTokens: 150000,
          maxTokens: 200000,
          percentage: 75,
        }),
      );
    });
    host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
      enqueueInjection,
    });
    // 大きな添付のレンダリングなどで詰まった先行 instruction を模す。
    void enqueueInjection(async () => {
      priorStarted.resolve();
      await releasePrior.promise;
      await host.send("prior instruction");
    });
    const done = host.run();
    await priorStarted.promise;
    releasePrior.resolve();
    await done;
    const noticeAt = injected.findIndex((t) =>
      t.startsWith("[kaoiro] Context"),
    );
    expect(noticeAt).toBeGreaterThan(-1);
    expect(injected.indexOf("prior instruction")).toBeLessThan(noticeAt);
  });

  // BR MF2: 同一 epoch での queue 失敗は budget を戻す — 通知 1 通を
  // 届かなかった send に食わせない。
  it("同 epoch の queue 失敗は次の変化した reading で再送する (MF2)", async () => {
    let call = 0;
    const firstReject = deferred<void>();
    const { queryFn, injected } = contextQueryFn(
      [
        { totalTokens: 150000, maxTokens: 200000, percentage: 75 },
        { totalTokens: 160000, maxTokens: 200000, percentage: 80 },
      ],
      async function* (sync) {
        yield result("success", { result: "1" });
        await sync.refresh();
        await firstReject.promise;
        yield result("success", { result: "2" });
        await sync.refresh();
        await sync.injection();
      },
    );
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
      enqueueInjection: (task) => {
        call += 1;
        if (call !== 1) return task();
        return Promise.reject(new Error("queue full")).finally(() => {
          queueMicrotask(firstReject.resolve);
        });
      },
    });
    await host.run();
    const notices = injected.filter((t) => t.startsWith("[kaoiro] Context"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("80%");
  });

  // BR MF2: 旧 epoch の遅延 reject が、新 epoch が既に確保した budget を
  // 巻き戻してはいけない (巻き戻すと新 epoch で 2 通目が出る)。
  it("旧 epoch の遅延 reject は新 epoch の budget を戻さない (MF2)", async () => {
    let rejectStale!: (err: Error) => void;
    let call = 0;
    const { queryFn, injected } = contextQueryFn(
      [
        { totalTokens: 150000, maxTokens: 200000, percentage: 75 },
        { totalTokens: 20000, maxTokens: 200000, percentage: 10 }, // 圧縮確認
        { totalTokens: 150000, maxTokens: 200000, percentage: 75 }, // 再超過
        { totalTokens: 160000, maxTokens: 200000, percentage: 80 },
      ],
      async function* (sync) {
        yield result("success", { result: "1" });
        await sync.refresh();
        yield msg({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "manual", pre_tokens: 150000 },
        });
        await sync.refresh();
        yield result("success", { result: "2" });
        await sync.refresh();
        yield result("success", { result: "3" });
        await sync.refresh();
        await sync.injection();
      },
    );
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
      enqueueInjection: (task) => {
        call += 1;
        // 1 本目 (旧 epoch) は宙吊りにし、新 epoch が通知を確保した直後に
        // 初めて reject させる。
        if (call === 1) {
          return new Promise<void>((_resolve, reject) => {
            rejectStale = reject;
          });
        }
        return task().then(() => rejectStale(new Error("late")));
      },
    });
    await host.run();
    const notices = injected.filter((t) => t.startsWith("[kaoiro] Context"));
    // 新 epoch の 1 通だけ。80% の reading で 2 通目が出ていない。
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("75%");
    expect(notices.some((t) => t.includes("80%"))).toBe(false);
  });

  // ADR-0055 phase-33 Stage A (issue #200): `request_compact`'s optional
  // `resume_prompt` fires on the wrapper's own next `compact_boundary`
  // observation. Stage A scope is wrapper-local only (no server change).
  describe("resume_prompt 発火 (ADR-0055 phase-33 Stage A)", () => {
    /** Same shape as contextQueryFn above: the background IIFE drains
     *  args.prompt into `injected` and signals `sync.injection()` once a
     *  "[kaoiro] Compaction"-prefixed turn lands, so a `script` that expects
     *  one can await it instead of guessing when the query may safely end
     *  (ending it too early would close the host before a delayed send —
     *  the MF2-style test below — ever reaches args.prompt). A `script`
     *  that expects NOTHING (the negative-case tests) simply never awaits
     *  it and returns on its own terms, same as contextQueryFn's TC-2. */
    function resumeQueryFn(
      script: (sync: {
        injection: () => Promise<void>;
      }) => AsyncGenerator<SDKMessage, void>,
    ): { queryFn: QueryFn; injected: string[] } {
      const injected: string[] = [];
      const injections = signalQueue();
      const queryFn = makeQueryFn((args: QueryArgs) => {
        void (async () => {
          for await (const turn of args.prompt) {
            const content = turn.message.content;
            if (typeof content !== "string") continue;
            injected.push(content);
            if (content.startsWith("[kaoiro] Compaction")) {
              await args.options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
                hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: `resume-${injected.length}`, prompt: content,
              } as never, undefined, { signal: new AbortController().signal });
              injections.signal();
            }
          }
        })();
        return asQuery(
          (async function* () {
            yield msg({ type: "system", subtype: "init", session_id: "s" });
            yield* script({ injection: injections.wait });
          })(),
          async () => {},
          async () => ({ totalTokens: 9000, maxTokens: 200000, percentage: 5 }),
        );
      });
      return { queryFn, injected };
    }

    const boundary = (preTokens: number): SDKMessage =>
      msg({
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: { trigger: "manual", pre_tokens: preTokens },
      });

    it("reserveResume 済みなら compact_boundary で固定前置 + 逐語を注入する", async () => {
      const { queryFn, injected } = resumeQueryFn(async function* (sync) {
        yield boundary(22315);
        yield result("success", { result: "ok" });
        await sync.injection();
      });
      const host = new AgentHost(config, {
        onState: () => {},
        queryFn,
        now: () => "T",
        enqueueInjection: (task) => task(),
      });
      host.reserveResume("issue #200 Stage A の続き。次は cli.ts の配線。");
      await host.run();
      const notes = injected.filter((t) => t.startsWith("[kaoiro] Compaction"));
      expect(notes).toHaveLength(1);
      // 逐語 (agent 自筆の resume_prompt 本文) が丸ごと残っている。
      expect(notes[0]).toContain(
        "issue #200 Stage A の続き。次は cli.ts の配線。",
      );
      // 固定前置の MUST 2 点: 出所の明示、即時全力再開を強制しない中立な文言。
      expect(notes[0]).toContain("resume note");
      expect(notes[0]).toContain("resume_prompt");
      expect(notes[0]).toContain("no need to resume at full speed");
    });

    it("reserveResume していなければ compact_boundary は何も注入しない (回帰: 省略時は現状と完全一致)", async () => {
      const { queryFn, injected } = resumeQueryFn(async function* () {
        yield boundary(22315);
        yield result("success", { result: "ok" });
      });
      const host = new AgentHost(config, {
        onState: () => {},
        queryFn,
        now: () => "T",
        enqueueInjection: (task) => task(),
      });
      await host.run();
      expect(
        injected.filter((t) => t.startsWith("[kaoiro] Compaction")),
      ).toEqual([]);
    });

    it("conversation_reset では発火しない — compact_boundary だけの契約", async () => {
      const { queryFn, injected } = resumeQueryFn(async function* () {
        yield msg({ type: "conversation_reset", new_conversation_id: "c-2" });
        yield result("success", { result: "ok" });
      });
      const host = new AgentHost(config, {
        onState: () => {},
        queryFn,
        now: () => "T",
        enqueueInjection: (task) => task(),
      });
      host.reserveResume("この予約は conversation_reset では発火してはいけない");
      await host.run();
      expect(
        injected.filter((t) => t.startsWith("[kaoiro] Compaction")),
      ).toEqual([]);
    });

    // code-review-assessment round 1 (BUG, survives 2/2): 上のテストは
    // conversation_reset "そのもの" で発火しないことしか見ておらず、
    // reset を挟んだ後の別の compact_boundary で予約が生き残って誤発火
    // することを見逃していた。reset の対象と無関係な note が、reset 後の
    // 会話へ「あなたが自分で残したメモです」と注入されるのを防ぐ。
    it("conversation_reset を挟むと予約は消え、直後の無関係な boundary でも発火しない", async () => {
      const { queryFn, injected } = resumeQueryFn(async function* () {
        yield msg({ type: "conversation_reset", new_conversation_id: "c-2" });
        yield result("success", { result: "1" });
        yield boundary(9000);
        yield result("success", { result: "2" });
      });
      const host = new AgentHost(config, {
        onState: () => {},
        queryFn,
        now: () => "T",
        enqueueInjection: (task) => task(),
      });
      host.reserveResume(
        "reset より前の予約 — reset 後の無関係な boundary で誤発火してはいけない",
      );
      await host.run();
      expect(
        injected.filter((t) => t.startsWith("[kaoiro] Compaction")),
      ).toEqual([]);
    });

    it("一度発火したら消費される — 新しい予約が無い 2 回目の boundary では再発火しない", async () => {
      const { queryFn, injected } = resumeQueryFn(async function* (sync) {
        yield boundary(22315);
        yield result("success", { result: "1" });
        await sync.injection();
        yield boundary(9000);
        yield result("success", { result: "2" });
      });
      const host = new AgentHost(config, {
        onState: () => {},
        queryFn,
        now: () => "T",
        enqueueInjection: (task) => task(),
      });
      host.reserveResume("1 回目の boundary だけで消費される予約");
      await host.run();
      expect(
        injected.filter((t) => t.startsWith("[kaoiro] Compaction")),
      ).toHaveLength(1);
    });

    // BR MF2 と同じ懸念 (B1 の閾値通知に対する既存テストの裏取り) を
    // resume_prompt にも適用する: 先に積まれた遅い send を追い越して
    // SDK 入力ストリームへ出てはいけない。
    it("先行する遅い send を追い越さない (MF2 と同型)", async () => {
      const priorStarted = deferred<void>();
      const releasePrior = deferred<void>();
      let chain: Promise<void> = Promise.resolve();
      const enqueueInjection = (task: () => Promise<void>): Promise<void> => {
        const queued = chain.then(task);
        chain = queued.catch(() => {});
        return queued;
      };
      let host!: AgentHost;
      const { queryFn, injected } = resumeQueryFn(async function* (sync) {
        yield boundary(22315);
        yield result("success", { result: "ok" });
        await sync.injection();
      });
      host = new AgentHost(config, {
        onState: () => {},
        queryFn,
        now: () => "T",
        enqueueInjection,
      });
      host.reserveResume("追い越してはいけない予約");
      void enqueueInjection(async () => {
        priorStarted.resolve();
        await releasePrior.promise;
        await host.send("prior instruction");
      });
      const done = host.run();
      await priorStarted.promise;
      releasePrior.resolve();
      await done;
      const noteAt = injected.findIndex((t) =>
        t.startsWith("[kaoiro] Compaction"),
      );
      expect(noteAt).toBeGreaterThan(-1);
      expect(injected.indexOf("prior instruction")).toBeLessThan(noteAt);
    });

    // A singleton slot would let a second reservation silently overwrite
    // the first, misdelivering it to the wrong compaction. FIFO must keep
    // two in-flight /compact reservations distinct and deliver each to
    // its own boundary in order.
    it("多重予約は上書きされず、FIFO でそれぞれの boundary に届く", async () => {
      const { queryFn, injected } = resumeQueryFn(async function* (sync) {
        yield boundary(22315);
        yield result("success", { result: "1" });
        await sync.injection();
        yield boundary(9000);
        yield result("success", { result: "2" });
        await sync.injection();
      });
      const host = new AgentHost(config, {
        onState: () => {},
        queryFn,
        now: () => "T",
        enqueueInjection: (task) => task(),
      });
      host.reserveResume("1本目の /compact の予約 A");
      host.reserveResume("2本目の /compact の予約 B");
      await host.run();
      const notes = injected.filter((t) => t.startsWith("[kaoiro] Compaction"));
      expect(notes).toHaveLength(2);
      expect(notes[0]).toContain("1本目の /compact の予約 A");
      expect(notes[0]).not.toContain("2本目の /compact の予約 B");
      expect(notes[1]).toContain("2本目の /compact の予約 B");
      expect(notes[1]).not.toContain("1本目の /compact の予約 A");
    });

    // A failed compact_result never reaches compact_boundary, so a
    // singleton slot would stay set and fire on the NEXT, unrelated
    // successful boundary. The failed slot must be retired silently, and
    // a reservation queued behind it must still reach its own (later)
    // boundary.
    it("compact_result: failed は先頭を無発火で consume し、後続の予約は生き残る", async () => {
      const { queryFn, injected } = resumeQueryFn(async function* (sync) {
        yield msg({
          type: "system",
          subtype: "status",
          status: null,
          compact_result: "failed",
        });
        yield result("success", { result: "1" });
        yield boundary(9000);
        yield result("success", { result: "2" });
        await sync.injection();
      });
      const host = new AgentHost(config, {
        onState: () => {},
        queryFn,
        now: () => "T",
        enqueueInjection: (task) => task(),
      });
      host.reserveResume("失敗した /compact の予約 — 発火してはいけない");
      host.reserveResume("成功した2本目の /compact の予約 — これは発火する");
      await host.run();
      const notes = injected.filter((t) => t.startsWith("[kaoiro] Compaction"));
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain("成功した2本目の /compact の予約");
      expect(notes[0]).not.toContain("失敗した /compact の予約");
    });

    it("conversation_reset は先頭だけでなく queue 全体を破棄する", async () => {
      const { queryFn, injected } = resumeQueryFn(async function* () {
        yield msg({ type: "conversation_reset", new_conversation_id: "c-2" });
        yield result("success", { result: "1" });
        yield boundary(9000);
        yield result("success", { result: "2" });
      });
      const host = new AgentHost(config, {
        onState: () => {},
        queryFn,
        now: () => "T",
        enqueueInjection: (task) => task(),
      });
      host.reserveResume("reset 前の予約 A — 破棄されるべき");
      host.reserveResume("reset 前の予約 B — これも破棄されるべき");
      await host.run();
      expect(
        injected.filter((t) => t.startsWith("[kaoiro] Compaction")),
      ).toEqual([]);
    });

    // The tests above call host.reserveResume() directly, bypassing the
    // real request_compact handler's own null/prompt distinction — a
    // mutation that pushes reservations conditionally (e.g. skipping the
    // null marker for an omitted resume_prompt) would still leave them
    // green, since each only ever queues non-null entries. Drive the same
    // omitted-then-given sequence through the REAL handler instead, and
    // pin WHICH boundary the fire is attributed to (not just the final
    // text, which a shifted-by-one FIFO can still reproduce byte-for-byte
    // at the wrong boundary).
    it("実 handler 経由の省略予約→prompt予約は、対応する boundary にだけ発火する", async () => {
      let currentBoundary = 0;
      const { queryFn, injected } = resumeQueryFn(async function* (sync) {
        currentBoundary = 1;
        yield boundary(22315);
        yield result("success", { result: "1" });
        currentBoundary = 2;
        yield boundary(9000);
        yield result("success", { result: "2" });
        await sync.injection();
      });
      const firedAtBoundary: number[] = [];
      const enqueueInjection = (
        task: () => Promise<void>,
      ): Promise<void> => {
        firedAtBoundary.push(currentBoundary);
        return task();
      };
      let host!: AgentHost;
      const tool = requestCompactDescriptor({
        send: async () => {},
        reserveResume: (prompt) => host.reserveResume(prompt),
      });
      host = new AgentHost(config, {
        onState: () => {},
        queryFn,
        now: () => "T",
        enqueueInjection,
      });
      await tool.handler({}); // reservation for /compact #1: omitted
      await tool.handler({ resume_prompt: "2本目の予約の本文" }); // /compact #2
      await host.run();
      const notes = injected.filter((t) => t.startsWith("[kaoiro] Compaction"));
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain("2本目の予約の本文");
      // The discriminating assertion: the fire must be attributed to
      // boundary 2 (the /compact that actually carried this prompt), not
      // boundary 1 — a FIFO that dropped the null marker would shift this
      // entry to fire one boundary early with the exact same text.
      expect(firedAtBoundary).toEqual([2]);
    });
  });

  describe("session_lifecycle 発火 (ADR-0055 phase-33 Stage B)", () => {
    type LifecycleEvent = {
      kind: SessionLifecycleKind;
      trigger?: SessionLifecycleTrigger;
      at: string;
    };

    function lifecycleQueryFn(
      messages: SDKMessage[],
    ): { queryFn: QueryFn; events: LifecycleEvent[] } {
      const events: LifecycleEvent[] = [];
      return {
        queryFn: scriptedQuery(messages),
        events,
      };
    }

    function makeHost(
      events: LifecycleEvent[],
      queryFn: QueryFn,
    ): AgentHost {
      return new AgentHost(config, {
        onState: () => {},
        onSessionLifecycle: (kind, trigger, at) => {
          events.push(
            trigger === undefined ? { kind, at } : { kind, trigger, at },
          );
        },
        queryFn,
        now: () => "T",
        enqueueInjection: (task) => task(),
      });
    }

    const boundary = (metadata: Record<string, unknown> = {}): SDKMessage =>
      msg({
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: { trigger: "manual", pre_tokens: 1000, ...metadata },
      });

    it("compacting 観測で kind=compacting を trigger 無しで報告する", async () => {
      const { queryFn, events } = lifecycleQueryFn([
        msg({ type: "system", subtype: "status", status: "compacting" }),
      ]);
      await makeHost(events, queryFn).run();
      expect(events).toEqual([{ kind: "compacting", at: "T" }]);
    });

    it("compact_failed 観測で kind=compact_failed を trigger 無しで報告する", async () => {
      const { queryFn, events } = lifecycleQueryFn([
        msg({
          type: "system",
          subtype: "status",
          status: null,
          compact_result: "failed",
        }),
      ]);
      await makeHost(events, queryFn).run();
      expect(events).toEqual([{ kind: "compact_failed", at: "T" }]);
    });

    it("conversation_reset 観測で kind=conversation_reset を trigger 無しで報告する", async () => {
      const { queryFn, events } = lifecycleQueryFn([
        msg({ type: "conversation_reset", new_conversation_id: "c-2" }),
      ]);
      await makeHost(events, queryFn).run();
      expect(events).toEqual([{ kind: "conversation_reset", at: "T" }]);
    });

    it("FIFO に対応する予約があれば trigger=request_compact (SDK trigger は無視)", async () => {
      const { queryFn, events } = lifecycleQueryFn([
        boundary({ trigger: "auto" }), // SDK says auto; our own FIFO wins.
        result("success", { result: "ok" }),
      ]);
      const host = makeHost(events, queryFn);
      host.reserveResume(null); // request_compact call with no resume_prompt
      await host.run();
      expect(events[0]).toMatchObject({
        kind: "compact_boundary",
        trigger: "request_compact",
      });
    });

    it("FIFO が空なら SDK trigger=auto を trigger=sdk_auto として報告する", async () => {
      const { queryFn, events } = lifecycleQueryFn([
        boundary({ trigger: "auto" }),
        result("success", { result: "ok" }),
      ]);
      await makeHost(events, queryFn).run();
      expect(events[0]).toEqual({
        kind: "compact_boundary",
        trigger: "sdk_auto",
        at: "T",
      });
    });

    it("FIFO が空なら SDK trigger=manual を trigger=manual として報告する (operator 直接 /compact 等)", async () => {
      const { queryFn, events } = lifecycleQueryFn([
        boundary({ trigger: "manual" }),
        result("success", { result: "ok" }),
      ]);
      await makeHost(events, queryFn).run();
      expect(events[0]).toEqual({
        kind: "compact_boundary",
        trigger: "manual",
        at: "T",
      });
    });

    it("FIFO が空かつ SDK trigger も無ければ trigger を省略する", async () => {
      const { queryFn, events } = lifecycleQueryFn([
        boundary({ trigger: undefined }),
        result("success", { result: "ok" }),
      ]);
      await makeHost(events, queryFn).run();
      expect(events[0]).toEqual({ kind: "compact_boundary", at: "T" });
    });

    it("resume_prompt 付き予約は resume_reserved を報告し、null 予約は報告しない", async () => {
      const { queryFn, events } = lifecycleQueryFn([]);
      const host = makeHost(events, queryFn);
      host.reserveResume(null);
      host.reserveResume("続きはここから");
      await host.run();
      expect(events).toEqual([{ kind: "resume_reserved", at: "T" }]);
    });

    it("compact_boundary で実発火すると compact_boundary の直後に resume_fired を報告する", async () => {
      const { queryFn, events } = lifecycleQueryFn([
        boundary({ trigger: "auto" }),
        result("success", { result: "ok" }),
      ]);
      const host = makeHost(events, queryFn);
      host.reserveResume("続きはここから");
      await host.run();
      expect(events.map((e) => e.kind)).toEqual([
        "resume_reserved",
        "compact_boundary",
        "resume_fired",
      ]);
      expect(events[1]).toMatchObject({ trigger: "request_compact" });
    });

    it("閾値通知の発火で kind=threshold_notice を trigger 無しで報告する", async () => {
      const events: LifecycleEvent[] = [];
      const queryFn = makeQueryFn(() => {
        async function* gen(): AsyncGenerator<SDKMessage, void> {
          yield result("success", { result: "ok" });
        }
        return asQuery(
          gen(),
          async () => {},
          async () => ({
            totalTokens: 180_000,
            maxTokens: 200_000,
            percentage: 90,
          }),
        );
      });
      await makeHost(events, queryFn).run();
      expect(events).toEqual([{ kind: "threshold_notice", at: "T" }]);
    });

    // ふじ Stage B round 1 must-fix B4 (2026-08-31): resume_fired /
    // threshold_notice previously emitted BEFORE #enqueueInjection, so a
    // rejected queue or a closed-guard trip inside the queued task still
    // left a "fired" record with no injection ever delivered. Emission now
    // happens after the guard and the actual send() — pinned by both the
    // negative cases here and the existing success-path tests above
    // (exactly 1 record, only on delivery).
    describe("記録は実送信の後にのみ発生する (queue reject / closed で残らない)", () => {
      const onSessionLifecycleFor =
        (events: LifecycleEvent[]) =>
        (
          kind: SessionLifecycleKind,
          trigger: SessionLifecycleTrigger | undefined,
          at: string,
        ): void => {
          events.push(
            trigger === undefined ? { kind, at } : { kind, trigger, at },
          );
        };

      it("resume_fired: queue reject 時は記録しない", async () => {
        const { queryFn, events } = lifecycleQueryFn([
          boundary({ trigger: "auto" }),
          result("success", { result: "ok" }),
        ]);
        const host = new AgentHost(config, {
          onState: () => {},
          onSessionLifecycle: onSessionLifecycleFor(events),
          queryFn,
          now: () => "T",
          enqueueInjection: () => Promise.reject(new Error("queue full")),
        });
        host.reserveResume("queue reject で消えるはずの予約");
        await host.run();
        expect(events.map((e) => e.kind)).not.toContain("resume_fired");
      });

      it("resume_fired: closed guard トリップ時は記録しない", async () => {
        const { queryFn, events } = lifecycleQueryFn([
          boundary({ trigger: "auto" }),
          result("success", { result: "ok" }),
        ]);
        let host!: AgentHost;
        host = new AgentHost(config, {
          onState: () => {},
          onSessionLifecycle: onSessionLifecycleFor(events),
          queryFn,
          now: () => "T",
          enqueueInjection: (task) => {
            host.close();
            return task();
          },
        });
        host.reserveResume("closed guard で消えるはずの予約");
        await host.run();
        expect(events.map((e) => e.kind)).not.toContain("resume_fired");
      });

      it("threshold_notice: queue reject 時は記録しない", async () => {
        const events: LifecycleEvent[] = [];
        const queryFn = makeQueryFn(() => {
          async function* gen(): AsyncGenerator<SDKMessage, void> {
            yield result("success", { result: "ok" });
          }
          return asQuery(
            gen(),
            async () => {},
            async () => ({
              totalTokens: 180_000,
              maxTokens: 200_000,
              percentage: 90,
            }),
          );
        });
        const host = new AgentHost(config, {
          onState: () => {},
          onSessionLifecycle: onSessionLifecycleFor(events),
          queryFn,
          now: () => "T",
          enqueueInjection: () => Promise.reject(new Error("queue full")),
        });
        await host.run();
        expect(events).toEqual([]);
      });

      it("threshold_notice: closed guard トリップ時は記録しない", async () => {
        const events: LifecycleEvent[] = [];
        const queryFn = makeQueryFn(() => {
          async function* gen(): AsyncGenerator<SDKMessage, void> {
            yield result("success", { result: "ok" });
          }
          return asQuery(
            gen(),
            async () => {},
            async () => ({
              totalTokens: 180_000,
              maxTokens: 200_000,
              percentage: 90,
            }),
          );
        });
        let host!: AgentHost;
        host = new AgentHost(config, {
          onState: () => {},
          onSessionLifecycle: onSessionLifecycleFor(events),
          queryFn,
          now: () => "T",
          enqueueInjection: (task) => {
            host.close();
            return task();
          },
        });
        await host.run();
        expect(events).toEqual([]);
      });
    });
  });

  // 藤 review S1: compact_error は SDK 由来の任意長文字列。log 上限を
  // 素通りしないことを path 全体で pin する。
  it("巨大な compact_error は system log として clip される (S1)", async () => {
    const logs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onLog: (e) => logs.push(e),
      queryFn: scriptedQuery([
        msg({
          type: "system",
          subtype: "status",
          status: null,
          compact_result: "failed",
          compact_error: "e".repeat(20_000),
        }),
      ]),
      now: () => "T",
    });
    await host.run();
    const line = logs.find((l) => l.payload.kind === "system");
    expect(line?.payload.truncated).toBe(true);
    expect(
      Buffer.byteLength(line?.payload.text as string, "utf8"),
    ).toBeLessThanOrEqual(16_384);
  });

  it("コスト不明の result は ext.cost を付けない", async () => {
    const logs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onLog: (e) => logs.push(e),
      queryFn: scriptedQuery([result("success", { result: "x" })]),
      now: () => "T",
    });
    await host.run();
    const res = logs.find((l) => l.type === "result");
    expect(res?.ext).toEqual({});
  });

  it("error result は payload に is_error / error_subtype / error_detail を relay (issue #123)", async () => {
    const logs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onLog: (e) => logs.push(e),
      queryFn: scriptedQuery([
        result("error_during_execution", {
          errors: ["tool crashed: EACCES"],
        }),
      ]),
      now: () => "T",
    });
    await host.run();
    const res = logs.find((l) => l.type === "result");
    expect(res?.payload).toEqual({
      is_error: true,
      error_subtype: "error_during_execution",
      error_detail: "tool crashed: EACCES",
    });
  });

  it("error_detail の credential 様文字列は clip 前に masking される (issue #300 round 2 M2)", async () => {
    // Regression: protocol.md previously documented error_detail as
    // unmasked for every engine; the contract was widened to require
    // masking here too (a tool-crash message can echo a secret same as a
    // Codex stderr tail can). Shares @kaoiro/agent-common's
    // redactCredentials with the Codex adapter.
    const logs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onLog: (e) => logs.push(e),
      queryFn: scriptedQuery([
        result("error_during_execution", {
          errors: ["tool crashed: api_key=abcdef123456"],
        }),
      ]),
      now: () => "T",
    });
    await host.run();
    const res = logs.find((l) => l.type === "result");
    expect(res?.payload).toEqual({
      is_error: true,
      error_subtype: "error_during_execution",
      error_detail: "tool crashed: api_key=********3456",
    });
  });

  // issue #287: real SDK shape ふじ2's investigation measured against HEAD —
  // assistant.error="authentication_failed" followed by a success-subtype
  // result with is_error=true and the auth text in `result`. Before the
  // fix this surfaced as a bare "done" with error_subtype="success" and no
  // error_code at all.
  it("success + is_error=true な auth failure は done を出さず error_code/summary/hint を relay (issue #287)", async () => {
    const logs: Envelope[] = [];
    const states: string[] = [];
    const host = new AgentHost(config, {
      onState: (e) => states.push(e.state),
      onLog: (e) => logs.push(e),
      queryFn: scriptedQuery([
        assistant([{ type: "text" }], "authentication_failed"),
        result("success", {
          is_error: true,
          result: "Failed to authenticate: OAuth session expired and could not be refreshed",
        }),
      ]),
      now: () => "T",
    });
    await host.run();
    expect(states).not.toContain("done");
    const res = logs.find((l) => l.type === "result");
    expect(res?.payload).toEqual({
      is_error: true,
      error_subtype: "error_during_execution",
      error_code: "authentication_failed",
      error_summary: "認証の有効期限が切れました。",
      recovery_hint:
        "ホストで claude を対話起動し /login で再認証、その後このセッションを再起動してください。",
    });
    // The raw SDK text must not leak onto the wire anywhere in this payload
    // (こはく裁定: error_summary/recovery_hint are wrapper-owned text only).
    expect(JSON.stringify(res?.payload)).not.toContain("OAuth session expired");
  });

  // ふじ2 round1 M2 / round2 M3: the fixed phrase above is not a stand-in
  // for a real secret shape -- pin a token-LIKE string. round1 spied
  // console.warn/console.error here, but AgentHost's actual production
  // sinks are process.stdout.write (printLog, cli.ts) and
  // process.stderr.write (#warn, host.ts) -- neither goes through
  // console.*, and this fixture replaces onLog with a plain array push, so
  // printLog is never even reached. Removed the vacuous console spy; the
  // wire-payload assertion below still holds (AgentHost's own boundary),
  // and the actual production-sink coverage (real cli.ts, real
  // process.stdout/stderr) now lives in
  // cli_error_surfacing_composition.test.ts, which drives the real
  // runClaudeCli() entrypoint end to end.
  it("token 風の raw SDK text は wire payload に一切現れない (issue #287 negative control)", async () => {
    const TOKEN_LIKE =
      "sk-ant-api03-XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
    const logs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onLog: (e) => logs.push(e),
      queryFn: scriptedQuery([
        assistant([{ type: "text" }], "authentication_failed"),
        result("success", {
          is_error: true,
          result: `Failed to authenticate: ${TOKEN_LIKE}`,
        }),
      ]),
      now: () => "T",
    });
    await host.run();
    const res = logs.find((l) => l.type === "result");
    expect(JSON.stringify(res?.payload)).not.toContain(TOKEN_LIKE);
  });

  it("success + is_error=true が続いた後の success はコードを持ち越さない (issue #287)", async () => {
    const logs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onLog: (e) => logs.push(e),
      queryFn: scriptedQuery([
        assistant([{ type: "text" }], "authentication_failed"),
        result("success", { is_error: true, result: "auth failed" }),
        assistant([{ type: "text" }]),
        result("success", { result: "recovered" }),
      ]),
      now: () => "T",
    });
    await host.run();
    const results = logs.filter((l) => l.type === "result");
    expect(results).toHaveLength(2);
    expect(results[1]?.payload).toEqual({ text: "recovered" });
    expect(results[1]?.payload).not.toHaveProperty("error_code");
  });

  it.each(["blocking_limit", "prompt_too_long"] as const)("reports Claude context reason %s with bounded diagnostics", async reason => {
    const logs: Envelope[] = [];
    const ends: Array<{ error?: { reason?: string; detail?: string } }> = [];
    const warnings: string[] = [];
    const host = new AgentHost(config, {
      onState: () => {}, onLog: e => logs.push(e), onTurnEnd: info => ends.push(info), warn: line => warnings.push(line),
      queryFn: scriptedQuery([
        assistant([{ type: "text" }], "invalid_request"),
        result("success", { is_error: true, result: "private content", terminal_reason: reason }),
      ]),
    });
    await host.run();
    expect(ends[0]?.error).toEqual({ reason: "prompt_too_long" });
    expect(logs.find(e => e.type === "result")?.payload).toMatchObject({
      error_code: "invalid_request", error_summary: "コンテキストの上限に達しました。",
      recovery_hint: "内容を要約するか、セッションを新しくしてください。",
    });
    expect(warnings).toContain(`[kaoiro] claude turn failure: ${JSON.stringify({ terminal_reason: reason, assistant_error_class: "invalid_request" })}`);
    expect(JSON.stringify(warnings)).not.toContain("private content");
  });

  it("retains known SDK failure reasons and assistant classes in diagnostics", async () => {
    const reasons = ["blocking_limit", "rapid_refill_breaker", "prompt_too_long", "image_error", "model_error", "api_error",
      "malformed_tool_use_exhausted", "aborted_streaming", "aborted_tools", "stop_hook_prevented", "hook_stopped",
      "tool_deferred", "max_turns", "background_requested", "completed", "budget_exhausted",
      "structured_output_retry_exhausted", "tool_deferred_unavailable", "turn_setup_failed"];
    const classes = ["authentication_failed", "oauth_org_not_allowed", "account_on_hold", "verification_required", "billing_error",
      "rate_limit", "overloaded", "invalid_request", "model_not_found", "server_error", "unknown", "max_output_tokens",
      "cloud_credential_error"];
    const warnings: string[] = [];
    const host = new AgentHost(config, { onState: () => {}, warn: line => warnings.push(line),
      queryFn: scriptedQuery(reasons.flatMap((reason, i) => [
        assistant([{ type: "text" }], classes[i % classes.length]),
        result("success", { is_error: true, terminal_reason: reason }),
      ])),
    });
    await host.run();
    for (const [i, reason] of reasons.entries()) {
      expect(warnings).toContain(`[kaoiro] claude turn failure: ${JSON.stringify({ terminal_reason: reason, assistant_error_class: classes[i % classes.length] })}`);
    }
  });

  it("does not expose unrecognized failure fields in diagnostic logs", async () => {
    const warnings: string[] = [];
    const host = new AgentHost(config, {
      onState: () => {}, warn: line => warnings.push(line),
      queryFn: scriptedQuery([
        assistant([{ type: "text" }], "private_class"),
        result("success", { is_error: true, result: "private content", terminal_reason: "private_reason" }),
        result("error_during_execution", { errors: ["private detail"] }),
      ]),
    });
    await host.run();
    expect(warnings).toContain('[kaoiro] claude turn failure: {"terminal_reason":"unknown","assistant_error_class":"unknown"}');
    expect(warnings).toContain('[kaoiro] claude turn failure: {"terminal_reason":"absent","assistant_error_class":"absent"}');
    expect(JSON.stringify(warnings)).not.toMatch(/private_/);
  });

  it("maps only the measured 429 result shape and does not carry its class to later failures", async () => {
    const ends: Array<{ error?: { reason?: string; detail?: string } }> = [];
    const host = new AgentHost(config, { onState: () => {}, onTurnEnd: info => ends.push(info),
      queryFn: scriptedQuery([
        assistant([{ type: "text" }], "rate_limit"),
        result("success", { is_error: true, result: "rate limit exceeded", terminal_reason: "api_error" }),
        result("success", { is_error: true, result: "other error", terminal_reason: "api_error" }),
        assistant([{ type: "text" }], "rate_limit"),
        result("success", { is_error: true, result: "context", terminal_reason: "blocking_limit" }),
        assistant([{ type: "text" }], "rate_limit"),
        result("success", { is_error: true, result: "model failure", terminal_reason: "model_error" }),
        assistant([{ type: "text" }], "rate_limit"),
        result("error_during_execution", { is_error: true, errors: ["other failure"], terminal_reason: "api_error" }),
      ]),
    });
    await host.run();
    expect(ends.map(end => end.error)).toEqual([
      { detail: "rate limit" }, { reason: "api_error" }, { reason: "prompt_too_long" },
      { reason: "model_error" }, { reason: "api_error", detail: "other failure" },
    ]);
  });

  it("error result は onTurnEnd に conversationIds=[](未タグ) + terminal_reason/error_detail を渡す (issue #127)", async () => {
    const turnEnds: {
      turnToken?: string;
      conversationIds: readonly string[];
      error?: { reason?: string; detail?: string };
    }[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onTurnEnd: (info) => turnEnds.push(info),
      queryFn: scriptedQuery([
        result("error_during_execution", {
          errors: ["tool crashed: EACCES"],
          terminal_reason: "prompt_too_long",
        }),
      ]),
      now: () => "T",
    });
    await host.run();
    expect(turnEnds).toEqual([
      {
        conversationIds: [],
        error: { reason: "prompt_too_long", detail: "tool crashed: EACCES" },
      },
    ]);
  });

  it("success result は onTurnEnd に conversationIds のみ(error無し)で渡す (issue #127)", async () => {
    const turnEnds: unknown[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onTurnEnd: (info) => turnEnds.push(info),
      queryFn: scriptedQuery([result("success", { result: "done" })]),
      now: () => "T",
    });
    await host.run();
    expect(turnEnds).toEqual([{ conversationIds: [] }]);
  });

  it("並存する複数 inter-agent injection は各ターンの conversationIds だけを解決する (issue #127 must-fix 1)", async () => {
    const turnEnds: {
      turnToken?: string;
      conversationIds: readonly string[];
      error?: { reason?: string; detail?: string };
    }[] = [];
    // Faithfully drains args.prompt (unlike scriptedQuery, which replays a
    // fixed script blind to input) so #input()'s per-turn tag shifting is
    // actually exercised: turn 1 (cnv-a) fails, turn 2 (cnv-b) succeeds.
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        let turn = 0;
        for await (const _m of args.prompt) {
          turn += 1;
          if (turn === 1) {
            yield msg({
              type: "result", result_index: nextResultIndex(),
              subtype: "error_during_execution",
              errors: ["boom"],
            });
          } else {
            yield msg({ type: "result", result_index: nextResultIndex(), subtype: "success", result: "ok" });
          }
        }
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, {
      onState: () => {},
      onTurnEnd: (info) => turnEnds.push(info),
      queryFn,
      now: () => "T",
    });
    const done = host.run();
    await host.send("peer A injection", undefined, ["cnv-a"]);
    await host.send("peer B injection", undefined, ["cnv-b"]);
    host.close();
    await done;

    expect(turnEnds.map((entry) => entry.conversationIds)).toEqual([
      ["cnv-a"],
      ["cnv-b"],
    ]);
    expect(turnEnds[0]?.error).toEqual({ detail: "boom" });
    expect(turnEnds.every((entry) => typeof entry.turnToken === "string")).toBe(
      true,
    );
    expect(new Set(turnEnds.map((entry) => entry.turnToken)).size).toBe(2);
  });

  it("1回の send() に複数 cid を渡すと1ターンとして onTurnEnd に全件まとめて渡す (issue #211 段階3, 合流turn)", async () => {
    const turnEnds: {
      turnToken?: string;
      conversationIds: readonly string[];
    }[] = [];
    // scriptedQuery() ignores args.prompt entirely (see its own doc), so
    // #input()'s per-turn tag shifting never runs under it — same reason
    // the "並存する複数..." test above uses a prompt-draining queryFn
    // instead.
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        for await (const _m of args.prompt) {
          yield msg({ type: "result", result_index: nextResultIndex(), subtype: "success", result: "ok" });
        }
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, {
      onState: () => {},
      onTurnEnd: (info) => turnEnds.push(info),
      queryFn,
      now: () => "T",
    });
    const done = host.run();
    await host.send("coalesced batch text", undefined, [
      "cnv-p",
      "cnv-q",
      "cnv-r",
    ]);
    host.close();
    await done;

    expect(turnEnds.map((entry) => entry.conversationIds)).toEqual([
      ["cnv-p", "cnv-q", "cnv-r"],
    ]);
    expect(turnEnds[0]?.turnToken).toEqual(expect.any(String));
  });

  it("issue #236 negative control: SDK の eager pull で B を A の result 前に受け取らない", async () => {
    const turnEnds: {
      turnToken?: string;
      conversationIds: readonly string[];
    }[] = [];
    // This fake SDK deliberately asks the input generator for B before it
    // yields A's result. Current code permits it and overwrites A's mutable
    // CID tag with B. The target barrier must keep `second` pending until the
    // first result has been processed, then let this generator yield B.
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        const input = args.prompt[Symbol.asyncIterator]();
        const first = await input.next();
        expect(first.done).toBe(false);
        const second = input.next();
        await expectPendingThroughReadyMicrotasks(second);

        yield result("success", { result: "A done" });
        const secondResult = await second;
        expect(secondResult.done).toBe(false);
        yield result("success", { result: "B done" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, {
      onState: () => {},
      onTurnEnd: (info) => turnEnds.push(info),
      queryFn,
      now: () => "T",
    });

    const done = host.run();
    await host.send("A", undefined, ["cid-a"]);
    await host.send("B", undefined, ["cid-b"]);
    host.close();
    await done;

    expect(turnEnds.map((entry) => entry.conversationIds)).toEqual([
      ["cid-a"],
      ["cid-b"],
    ]);
    expect(turnEnds.every((entry) => typeof entry.turnToken === "string")).toBe(
      true,
    );
    expect(new Set(turnEnds.map((entry) => entry.turnToken)).size).toBe(2);
  });

  it("issue #236: IA(A) → operator → IA(B) は token と CID を各 turn に正確に保つ", async () => {
    const turnEnds: {
      turnToken?: string;
      conversationIds: readonly string[];
    }[] = [];
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        for await (const _ of args.prompt) {
          yield result("success", { result: "ok" });
        }
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, {
      onState: () => {},
      onTurnEnd: (info) => turnEnds.push(info),
      queryFn,
      now: () => "T",
    });

    const done = host.run();
    await host.send("IA A", undefined, ["cid-a"], "ia-a");
    await host.send("operator", undefined, undefined, "operator");
    await host.send("IA B", undefined, ["cid-b"], "ia-b");
    host.close();
    await done;

    expect(turnEnds).toEqual([
      { turnToken: "ia-a", conversationIds: ["cid-a"] },
      { turnToken: "operator", conversationIds: [] },
      { turnToken: "ia-b", conversationIds: ["cid-b"] },
    ]);
  });

  it("issue #236: conversation_reset 単体は barrier を開かず後続 ResultMessage が A を終端する", async () => {
    const turnEnds: unknown[] = [];
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        const input = args.prompt[Symbol.asyncIterator]();
        await input.next();
        const second = input.next();
        yield msg({ type: "conversation_reset", new_conversation_id: "new" });
        await expectPendingThroughReadyMicrotasks(second);
        yield result("error_during_execution", { errors: ["A reset error"] });
        expect((await second).done).toBe(false);
        yield result("success", { result: "B done" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, {
      onState: () => {},
      onTurnEnd: (info) => turnEnds.push(info),
      queryFn,
      now: () => "T",
    });

    const done = host.run();
    await host.send("A", undefined, ["cid-a"], "reset-a");
    await host.send("B", undefined, ["cid-b"], "reset-b");
    await done;
    expect(turnEnds).toEqual([
      {
        turnToken: "reset-a",
        conversationIds: ["cid-a"],
        error: { detail: "A reset error" },
      },
      { turnToken: "reset-b", conversationIds: ["cid-b"] },
    ]);
  });

  it("issue #236: interrupt ACK 後の buffered A result まで B を yield せず token を保つ", async () => {
    const turnEnds: unknown[] = [];
    let armed!: () => void;
    const armedPromise = new Promise<void>((resolve) => {
      armed = resolve;
    });
    let acknowledgeInterrupt!: () => void;
    const interruptAcknowledged = new Promise<void>((resolve) => {
      acknowledgeInterrupt = resolve;
    });
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        const input = args.prompt[Symbol.asyncIterator]();
        await input.next();
        armed();
        await interruptAcknowledged;
        const second = input.next();
        await expectPendingThroughReadyMicrotasks(second);
        yield result("error_during_execution", { errors: ["interrupted A"] });
        expect((await second).done).toBe(false);
        yield result("success", { result: "B done" });
      }
      // This mimics the SDK control ACK only. The generator deliberately
      // emits A's buffered ResultMessage after that ACK.
      return asQuery(gen(), async () => acknowledgeInterrupt());
    });
    const host = new AgentHost(config, {
      onState: () => {},
      onTurnEnd: (info) => turnEnds.push(info),
      queryFn,
      now: () => "T",
    });

    const done = host.run();
    await host.send("A", undefined, ["cid-a"], "interrupt-a");
    await armedPromise;
    await host.send("B", undefined, ["cid-b"], "interrupt-b");
    await host.interrupt();
    await done;
    expect(turnEnds).toEqual([
      {
        turnToken: "interrupt-a",
        conversationIds: ["cid-a"],
        error: { detail: "interrupted A" },
      },
      { turnToken: "interrupt-b", conversationIds: ["cid-b"] },
    ]);
  });

  it("issue #236: stream EOF は active と未 yield queue の全 token を一度ずつ終端する", async () => {
    const turnEnds: unknown[] = [];
    let armed!: () => void;
    const armedPromise = new Promise<void>((resolve) => {
      armed = resolve;
    });
    let endStream!: () => void;
    const streamHeld = new Promise<void>((resolve) => {
      endStream = resolve;
    });
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        await args.prompt[Symbol.asyncIterator]().next();
        armed();
        await streamHeld;
        // EOF: no result for A, and B/C are still in AgentHost.#queue.
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, {
      onState: () => {},
      onTurnEnd: (info) => turnEnds.push(info),
      queryFn,
      now: () => "T",
    });

    const done = host.run();
    await host.send("A", undefined, ["cid-a"], "eof-a");
    await armedPromise;
    await host.send("B", undefined, ["cid-b"], "eof-b");
    await host.send("C", undefined, ["cid-c"], "eof-c");
    endStream();
    await done;
    expect(turnEnds).toEqual([
      {
        turnToken: "eof-a",
        conversationIds: ["cid-a"],
        error: { detail: "SDK stream ended before terminal result" },
        cancellation: { kind: "stream_eof", started: true },
      },
      {
        turnToken: "eof-b",
        conversationIds: ["cid-b"],
        error: { detail: "SDK stream ended before terminal result" },
        cancellation: { kind: "stream_eof", started: false },
      },
      {
        turnToken: "eof-c",
        conversationIds: ["cid-c"],
        error: { detail: "SDK stream ended before terminal result" },
        cancellation: { kind: "stream_eof", started: false },
      },
    ]);
  });

  it("issue #236: close は drain 中 turn の token を消さず late result で終端する", async () => {
    const turnEnds: unknown[] = [];
    let armed!: () => void;
    const armedPromise = new Promise<void>((resolve) => {
      armed = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        await args.prompt[Symbol.asyncIterator]().next();
        armed();
        await held;
        yield result("success", { result: "drained" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, {
      onState: () => {},
      onTurnEnd: (info) => turnEnds.push(info),
      queryFn,
      now: () => "T",
    });

    const done = host.run();
    await host.send("A", undefined, ["cid-a"], "close-token");
    await armedPromise;
    host.close();
    release();
    await done;
    expect(turnEnds).toEqual([
      { turnToken: "close-token", conversationIds: ["cid-a"] },
    ]);
  });

  it("issue #238: watchdog は queue 追加ではなく SDK input yield で開始し、実 SDK frame だけを progress として渡す", async () => {
    const starts: string[] = [];
    const progress: string[] = [];
    let allowInputPull!: () => void;
    const inputPullGate = new Promise<void>((resolve) => {
      allowInputPull = resolve;
    });
    let firstInputRead!: () => void;
    const firstInputReadPromise = new Promise<void>((resolve) => {
      firstInputRead = resolve;
    });
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        await inputPullGate;
        await args.prompt[Symbol.asyncIterator]().next();
        firstInputRead();
        // These frames are emitted by the SDK. The host must report them as
        // progress while the token is active; local send()/timer activity is
        // intentionally absent from this list.
        yield system();
        yield assistant([{ type: "text", text: "working" }]);
        yield result("success", { result: "done" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, {
      onState: () => {},
      onTurnStart: ({ turnToken }) => starts.push(turnToken),
      onTurnProgress: ({ turnToken }) => progress.push(turnToken),
      queryFn,
      now: () => "T",
    });
    const done = host.run();
    await host.send("A", undefined, ["cid-a"], "watch-a");
    // Dispatched/queued is not started until the SDK actually asks #input.
    expect(starts).toEqual([]);
    expect(progress).toEqual([]);

    allowInputPull();
    await firstInputReadPromise;
    host.close();
    await done;

    expect(starts).toEqual(["watch-a"]);
    expect(progress).toEqual(["watch-a", "watch-a", "watch-a"]);
  });

  it("issue #238: watchdog fail-stop は active token を未確定のまま保持し、未開始 queue だけを exact cancellation する", async () => {
    const turnEnds: unknown[] = [];
    const failStops: unknown[] = [];
    const states: string[] = [];
    let firstInputRead!: () => void;
    const firstInputReadPromise = new Promise<void>((resolve) => {
      firstInputRead = resolve;
    });
    let releaseActive!: () => void;
    const activeHeld = new Promise<void>((resolve) => {
      releaseActive = resolve;
    });
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        await args.prompt[Symbol.asyncIterator]().next();
        firstInputRead();
        await activeHeld;
        // A late frame must still be consumed for token attribution, but it
        // may not make the operator-facing state look recovered after the
        // watchdog has made error sticky.
        yield assistant([{ type: "text", text: "late after fail-stop" }]);
        yield result("success", { result: "late A terminal" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, {
      onState: (envelope) => states.push(envelope.state),
      onTurnEnd: (info) => turnEnds.push(info),
      onWatchdogFailStop: (info) => failStops.push(info),
      queryFn,
      now: () => "T",
    });
    const done = host.run();
    await host.send("A", undefined, ["cid-a"], "watch-a");
    await firstInputReadPromise;
    await host.send("B", undefined, ["cid-b"], "watch-b");

    expect(host.failStopTurnForWatchdog("wrong")).toBe(false);
    // This is the watchdog's token-mismatch fallback: it must close the
    // current host without pretending the stale watched token is attributable.
    expect(host.failStopForWatchdogAttributionUnknown()).toBe(true);
    await expect(host.send("C")).rejects.toThrow("agent host is closed");
    // B is known never to have reached the SDK, while A stays unreported
    // until its actual terminal ResultMessage arrives.
    expect(turnEnds).toEqual([
      {
        turnToken: "watch-b",
        conversationIds: ["cid-b"],
        error: {
          detail:
            "turn watchdog token attribution unavailable; host admission stopped pending operator recovery",
        },
        cancellation: { kind: "watchdog_fail_stop", started: false },
      },
    ]);
    expect(failStops).toEqual([
      {
        turnToken: "watch-a",
        conversationIds: ["cid-a"],
        attribution: "unattributed",
      },
    ]);
    expect(states).toContain("error");

    releaseActive();
    await done;
    expect(turnEnds).toEqual([
      expect.objectContaining({ turnToken: "watch-b" }),
      { turnToken: "watch-a", conversationIds: ["cid-a"] },
    ]);
    const errorIndex = states.lastIndexOf("error");
    expect(errorIndex).toBeGreaterThanOrEqual(0);
    expect(states.slice(errorIndex + 1)).toEqual([]);
  });

  it("rate_limit_event を ext.rate_limits として state_change に付与する (#16)", async () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn: scriptedQuery([
        msg({
          type: "rate_limit_event",
          rate_limit_info: {
            status: "allowed",
            rateLimitType: "five_hour",
            utilization: 0.5,
            resetsAt: 1781480000,
          },
        }),
        assistant([{ type: "text", text: "hi" }]),
      ]),
      now: () => "T",
    });
    await host.run();
    // rate_limit_event yields no state; the next state_change carries the ext.
    const thinking = envs.find((e) => e.state === "thinking");
    expect(thinking?.ext).toMatchObject({
      rate_limits: {
        five_hour: {
          status: "allowed",
          utilization: 0.5,
          resets_at: 1781480000,
        },
      },
    });
  });

  it("同一windowのpartial eventだけutilizationを保持し、新resetでは破棄する", async () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn: scriptedQuery([
        msg({
          type: "rate_limit_event",
          rate_limit_info: {
            status: "allowed",
            rateLimitType: "five_hour",
            utilization: 0.42,
            resetsAt: 1781480000,
          },
        }),
        msg({
          type: "rate_limit_event",
          rate_limit_info: {
            status: "allowed",
            rateLimitType: "five_hour",
          },
        }),
        assistant([{ type: "text", text: "same window" }]),
        msg({
          type: "rate_limit_event",
          rate_limit_info: {
            status: "allowed",
            rateLimitType: "five_hour",
            resetsAt: 1781490000,
          },
        }),
        msg({
          type: "rate_limit_event",
          rate_limit_info: {
            status: "allowed_warning",
            rateLimitType: "seven_day",
            utilization: 0.73,
            resetsAt: 1782000000,
          },
        }),
        assistant([{ type: "text", text: "new window" }]),
      ]),
      now: () => "T",
    });
    await host.run();

    const sameWindow = envs.find(
      (e) =>
        e.state === "thinking" &&
        (
          e.ext.rate_limits as
            Record<string, { resets_at?: number }> | undefined
        )?.five_hour?.resets_at === 1781480000,
    );
    expect(sameWindow?.ext).toMatchObject({
      rate_limits: {
        five_hour: {
          status: "allowed",
          utilization: 0.42,
          resets_at: 1781480000,
        },
      },
    });
    const newWindow = envs.find(
      (e) =>
        e.state === "thinking" &&
        (
          e.ext.rate_limits as
            Record<string, { resets_at?: number }> | undefined
        )?.five_hour?.resets_at === 1781490000,
    );
    expect(newWindow?.ext).toMatchObject({
      rate_limits: {
        five_hour: {
          status: "allowed",
          resets_at: 1781490000,
        },
        seven_day: {
          status: "allowed_warning",
          utilization: 0.73,
          resets_at: 1782000000,
        },
      },
    });
    expect(
      (
        newWindow?.ext.rate_limits as
          Record<string, Record<string, unknown>> | undefined
      )?.five_hour,
    ).not.toHaveProperty("utilization");
  });

  it("sparse な rate_limit_event を /usage の5h・7day利用率で補完する (#154)", async () => {
    const envs: Envelope[] = [];
    const ratesPublished = deferred<void>();
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        // SDK 0.3.220 の実測形: allowed 中の stream event は 5h の
        // status/reset だけで utilization と seven_day を省略する。
        yield msg({
          type: "rate_limit_event",
          rate_limit_info: {
            status: "allowed",
            rateLimitType: "five_hour",
            resetsAt: 1785644400,
          },
        });
        yield assistant([{ type: "text", text: "hi" }]);
      }
      return asQuery(gen(), async () => {}, undefined, {
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET:
          async () => ({
            rate_limits_available: true,
            rate_limits: {
              five_hour: {
                utilization: 3,
                resets_at: "2026-08-02T04:20:00.307635+00:00",
              },
              seven_day: {
                utilization: 2,
                resets_at: "2026-08-08T04:00:00.307656+00:00",
              },
            },
          }),
      });
    });
    const host = new AgentHost(config, {
      onState: (e) => {
        envs.push(e);
        const limits = e.ext.rate_limits as
          Record<string, { utilization?: number }> | undefined;
        if (
          limits?.five_hour?.utilization === 0.03 &&
          limits.seven_day?.utilization === 0.02
        ) {
          ratesPublished.resolve();
        }
      },
      queryFn,
      now: () => "T",
    });

    await host.run();
    await ratesPublished.promise;

    const limits = envs.at(-1)?.ext.rate_limits as
      Record<string, Record<string, unknown>> | undefined;
    expect(limits).toMatchObject({
      five_hour: {
        status: "allowed",
        // /usage is a 0..100 percent API; the wrapper normalizes it to the
        // ext.rate_limits 0..1 convention consumed by the dashboard.
        utilization: 0.03,
        resets_at: 1785644400,
      },
      seven_day: {
        utilization: 0.02,
        resets_at: 1786161600,
      },
    });
  });

  it("init メッセージから ext.model / ext.cwd を付与する (#16)", async () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn: scriptedQuery([
        msg({
          type: "system",
          subtype: "init",
          model: "claude-x",
          cwd: "/repo",
        }),
        assistant([{ type: "text", text: "hi" }]),
      ]),
      now: () => "T",
    });
    await host.run();
    const e = envs.find((env) => env.state === "thinking");
    expect(e?.ext).toMatchObject({ model: "claude-x", cwd: "/repo" });
  });

  it("楽観 stamp: options.modelSource='config' で SDK init 前から ext.model_source が付き、init 後も source を維持する (phase-15 15-4b)", async () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      modelSource: "config",
      queryOptions: { model: "claude-opus-4-7" },
      queryFn: makeQueryFn(() => {
        async function* gen(): AsyncGenerator<SDKMessage, void> {
          // SDK init が別綴り (正規化名) を返しても source は "config" のまま
          // 維持されること — 値の由来を伝える field なので default に書き換えない。
          // 同一 model かどうかは catalog が裏付ける (issue #363): pick の
          // resolvedModel が init の綴りに一致するので fallback ではなく、
          // pick はそのままの綴りで保持される (effective / 表示ともに)。
          yield msg({
            type: "system",
            subtype: "init",
            model: "claude-opus-4-7-normalized",
            cwd: "/repo",
          });
          yield assistant([{ type: "text", text: "hi" }]);
          yield result("success", { result: "ok" });
        }
        return asQuery(gen(), async () => {}, undefined, {
          supportedModels: async () => [
            {
              value: "claude-opus-4-7",
              displayName: "Opus 4.7",
              description: "o",
              resolvedModel: "claude-opus-4-7-normalized",
            },
          ],
        });
      }),
      now: () => "T",
    });
    await host.run();
    expect(host.statusExtSnapshot()).toMatchObject({
      model: "claude-opus-4-7",
      model_source: "config",
      effective: {
        model: "claude-opus-4-7",
        model_source: "config",
      },
    });
    expect(envs.some((e) => e.ext?.model_source === "fallback")).toBe(false);
  });

  it("楽観 stamp: options.modelSource='env' でも SDK init 後 source を維持する (phase-15 15-4b)", async () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      modelSource: "env",
      queryOptions: { model: "claude-from-env" },
      queryFn: scriptedQuery([
        msg({
          type: "system",
          subtype: "init",
          model: "claude-from-env",
          cwd: "/repo",
        }),
        assistant([{ type: "text", text: "hi" }]),
      ]),
      now: () => "T",
    });
    await host.run();
    const afterInit = envs.find((e) => e.state === "thinking");
    expect(afterInit?.ext).toMatchObject({
      model: "claude-from-env",
      model_source: "env",
    });
  });

  it("楽観 stamp: modelSource 未指定なら SDK init で model_source='default' が初出現する (phase-15 15-4b)", async () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn: scriptedQuery([
        msg({
          type: "system",
          subtype: "init",
          model: "claude-sonnet-x",
          cwd: "/repo",
        }),
        assistant([{ type: "text", text: "hi" }]),
      ]),
      now: () => "T",
    });
    await host.run();
    const afterInit = envs.find((e) => e.state === "thinking");
    expect(afterInit?.ext).toMatchObject({
      model: "claude-sonnet-x",
      model_source: "default",
    });
  });

  it("session_capabilities を engine と一緒に stamp する (ADR-0034 F1, phase-15 15-14)", async () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn: scriptedQuery([
        msg({
          type: "system",
          subtype: "init",
          model: "claude-x",
          cwd: "/repo",
        }),
        assistant([{ type: "text", text: "hi" }]),
      ]),
      now: () => "T",
    });
    await host.run();
    // session_capabilities は #statusExt から unconditional に stamp されるため
    // 全 state_change に乗る (ADR-0034 F1、spawn-direct advertise の実装契約)。
    // envs[0] を採るのは「init 到達を待たない」ことの demonstrate 用。
    // The bootstrap-only default floor does not establish a model-specific
    // effort catalog, so effort switching stays unavailable until a source
    // reports a usable row.
    // supports_session_reset は phase-17 17-6 で adapter 側の flip が完了。
    // wrapper/runner/server が F2 fresh-relaunch handshake を提供する
    // session としての true 明示 + 対応 modes 列挙。dashboard 側の
    // Composer intercept (17-8) は δ で追加。
    const first = envs[0]!;
    expect(first.ext?.session_capabilities).toEqual({
      supports_attachments: true,
      supports_user_input_dialog: true,
      supports_model_switch: true,
      supports_effort_switch: false,
      supports_session_reset: true,
      session_reset_modes: ["new", "clear"],
      supports_context_usage: true,
      supports_permission_mode_switch: true,
    });
    expect(envs.at(-1)?.ext.session_capabilities).toMatchObject({
      supports_permission_mode_switch: true,
    });
  });

  it("init の slash_commands を ext.slash_commands に付与する (#34)", async () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn: scriptedQuery([
        msg({
          type: "system",
          subtype: "init",
          model: "claude-x",
          cwd: "/repo",
          slash_commands: ["model", "review", "clear"],
        }),
        assistant([{ type: "text", text: "hi" }]),
      ]),
      now: () => "T",
    });
    await host.run();
    const e = envs.find((env) => env.state === "thinking");
    expect(e?.ext?.slash_commands).toEqual(["model", "review", "clear"]);
  });

  it("init 時に supportedCommands() を取得して ext.slash_commands を更新・即時 emit する (issue #424)", async () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn: makeQueryFn(() => {
        async function* gen(): AsyncGenerator<SDKMessage, void> {
          yield msg({
            type: "system",
            subtype: "init",
            slash_commands: ["init-cmd"],
          });
          yield assistant([{ type: "text", text: "working" }]);
          yield result("success", { result: "done" });
        }
        const q = asQuery(gen());
        q.supportedCommands = async () => [
          { name: "supported-cmd", description: "", argumentHint: "" },
          { name: "built-in-browser", description: "", argumentHint: "", aliases: ["anthropic-skills:built-in-browser"] },
        ];
        return q;
      }),
      now: () => "T",
    });
    await host.run("prompt");
    expect(host.statusExtSnapshot().slash_commands).toEqual([
      "supported-cmd",
      "anthropic-skills:built-in-browser",
    ]);
    expect(
      envs.some((env) =>
        Array.isArray(env.ext?.slash_commands) &&
        env.ext.slash_commands.includes("supported-cmd"),
      ),
    ).toBe(true);
  });

  it("commands_changed メッセージで slash_commands を動的更新・即時 emit する (issue #424)", async () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn: makeQueryFn(() => {
        async function* gen(): AsyncGenerator<SDKMessage, void> {
          yield msg({
            type: "system",
            subtype: "init",
            slash_commands: ["init-cmd"],
          });
          yield assistant([{ type: "text", text: "working" }]);
          yield msg({
            type: "system",
            subtype: "commands_changed",
            commands: [
              { name: "dynamic-cmd" },
              { name: "built-in-browser", aliases: ["anthropic-skills:built-in-browser"] },
            ],
          });
        }
        return asQuery(gen());
      }),
      now: () => "T",
    });
    await host.run("prompt");
    expect(host.statusExtSnapshot().slash_commands).toEqual([
      "dynamic-cmd",
      "anthropic-skills:built-in-browser",
    ]);
    expect(
      envs.some((env) =>
        Array.isArray(env.ext?.slash_commands) &&
        env.ext.slash_commands.includes("dynamic-cmd"),
      ),
    ).toBe(true);
  });

  it("getContextUsage を version 付き ext.context / context_budget / ext.model として付与する (#16/#254)", async () => {
    const envs: Envelope[] = [];
    const usage = {
      totalTokens: 50,
      maxTokens: 100,
      percentage: 50,
      model: "claude-test",
    };
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield assistant([{ type: "text", text: "hi" }]);
        yield result("success", { result: "ok" });
        // A state_change AFTER the result, by which point the fire-and-forget
        // context refresh has resolved and is stamped into ext.
        yield assistant([{ type: "text", text: "more" }]);
      }
      return asQuery(
        gen(),
        async () => {},
        async () => usage,
      );
    });
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn,
      now: () => "T",
    });
    await host.run();
    const withCtx = envs.filter((e) => e.state === "thinking").at(-1);
    expect(withCtx?.ext).toMatchObject({
      model: "claude-test",
      context: { used_tokens: 50, max_tokens: 100, used_percentage: 50 },
      // 設定未指定時は 60% の作業予算。生窓 100 token の場合は
      // 60 token 分母なので、50 token 使用は 83%（丸め）になる。
      context_budget: {
        work_budget_tokens: 60,
        work_budget_percentage: 83,
      },
    });
    // context_budget は独立メッセージではなく、ADR-0015 準拠の
    // state_change envelope に追加される open-schema field。
    expect(withCtx?.version).toBe("0");
  });

  it("設定した作業予算率で context_budget の分母を切替える (#254)", async () => {
    const envs: Envelope[] = [];
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield assistant([{ type: "text", text: "hi" }]);
        yield result("success", { result: "ok" });
        yield assistant([{ type: "text", text: "more" }]);
      }
      return asQuery(
        gen(),
        async () => {},
        async () => ({ totalTokens: 50, maxTokens: 100, percentage: 50 }),
      );
    });
    const host = new AgentHost(
      { ...config, context_work_budget_percent: 80 },
      { onState: (e) => envs.push(e), queryFn, now: () => "T" },
    );
    await host.run();
    expect(
      envs.filter((e) => e.state === "thinking").at(-1)?.ext,
    ).toMatchObject({
      context_budget: {
        work_budget_tokens: 80,
        work_budget_percentage: 63,
      },
    });
  });

  it("init 直後にも getContextUsage が発火し ext.context が付く (ADR-0040)", async () => {
    // init trigger 追加後の効果: 従来は result 到達まで context が乗らなかった
    // (L380 の legacy test を参照)。init 直後の #refreshContextUsageForInit
    // で system_prompt / tools / MCP / memory_files 分の usage が
    // 最初の assistant state_change 時点で ext に載る。
    const envs: Envelope[] = [];
    const initPublished = deferred<void>();
    const usage = {
      totalTokens: 5000,
      maxTokens: 200000,
      percentage: 3,
      model: "claude-init",
    };
    const getContextUsage = vi.fn(async () => usage);
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({
          type: "system",
          subtype: "init",
          model: "claude-init",
          cwd: "/repo",
        });
        await initPublished.promise;
        yield assistant([{ type: "text", text: "hi" }]);
        yield result("success", { result: "ok" });
      }
      return asQuery(gen(), async () => {}, getContextUsage);
    });
    const host = new AgentHost(config, {
      onState: (e) => {
        envs.push(e);
        if (
          (e.ext as { context?: { used_tokens?: number } }).context
            ?.used_tokens === 5000
        ) {
          initPublished.resolve();
        }
      },
      queryFn,
      now: () => "T",
    });
    await host.run();
    const firstThinking = envs.find((e) => e.state === "thinking");
    expect(firstThinking?.ext).toMatchObject({
      context: {
        used_tokens: 5000,
        max_tokens: 200000,
        used_percentage: 3,
      },
    });
    // getContextUsage は少なくとも init 由来で 1 回、result 由来で 1 回発火する。
    expect(getContextUsage.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("init trigger は 1 回目 throw でも短い backoff で再試行する (ADR-0040 must-fix D、turn-5 R3)", async () => {
    // 実 SDK の init race は control_request が throw する形で観測される
    // ため、1 回目 throw → 2 回目 success の retry を pin する。
    // #refreshContextUsage は内部で try/catch 済のため throw は握り潰され、
    // #context は null のまま → for-init helper の bounded retry へ進む。
    const envs: Envelope[] = [];
    const retryPublished = deferred<void>();
    let call = 0;
    const usage = {
      totalTokens: 1200,
      maxTokens: 200000,
      percentage: 1,
      model: "claude-retry",
    };
    const getContextUsage = vi.fn(async () => {
      call += 1;
      if (call === 1) throw new Error("transient control race");
      return usage;
    });
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({
          type: "system",
          subtype: "init",
          model: "claude-retry",
          cwd: "/repo",
        });
        await retryPublished.promise;
        yield assistant([{ type: "text", text: "hi" }]);
        yield result("success", { result: "ok" });
      }
      return asQuery(gen(), async () => {}, getContextUsage);
    });
    const host = new AgentHost(config, {
      onState: (e) => {
        envs.push(e);
        if (
          (e.ext as { context?: { used_tokens?: number } }).context
            ?.used_tokens === 1200
        ) {
          retryPublished.resolve();
        }
      },
      queryFn,
      now: () => "T",
    });
    await host.run();
    expect(call).toBeGreaterThanOrEqual(2);
    const firstThinking = envs.find((e) => e.state === "thinking");
    expect(firstThinking?.ext.context).toMatchObject({
      used_tokens: 1200,
      used_percentage: 1,
    });
  });

  it("同値 refresh は追加 state_change を発火しない (dedup 厳密、藤 review turn-5 R2)", async () => {
    // 藤 review R2: dedup を削除しても通る過去 test を厳密化。
    // 同一 script (同数の result / 同数の state 遷移) 下で、getContextUsage が
    // 「毎回同値を返す」場合と「毎回異値を返す」場合の envelope 総数を比較。
    // dedup が働いていれば同値 side は追加 emit ゼロ、異値 side は毎 refresh
    // ごとに 1 追加 emit する — 差分が「dedup により抑止された emit の数」。
    // 差 == 発火想定回数 (= result 数) を assert し、dedup 消去時の regression
    // (差 == 0 になり test fail) を検出できる。
    async function runWith(
      getContextUsage: () => Promise<unknown>,
    ): Promise<Envelope[]> {
      const envs: Envelope[] = [];
      const refreshes = signalQueue();
      const queryFn = makeQueryFn(() => {
        async function* gen(): AsyncGenerator<SDKMessage, void> {
          yield msg({
            type: "system",
            subtype: "init",
            model: "claude-dedup",
            cwd: "/repo",
          });
          await refreshes.wait();
          yield result("success", { result: "1" });
          await refreshes.wait();
          yield result("success", { result: "2" });
          await refreshes.wait();
          yield result("success", { result: "3" });
          await refreshes.wait();
        }
        return asQuery(
          gen(),
          async () => {},
          () =>
            new Promise((resolve, reject) => {
              void getContextUsage().then(
                (usage) => {
                  resolve(usage);
                  queueMicrotask(refreshes.signal);
                },
                (error: unknown) => {
                  reject(error);
                  queueMicrotask(refreshes.signal);
                },
              );
            }),
        );
      });
      const host = new AgentHost(config, {
        onState: (e) => envs.push(e),
        queryFn,
        now: () => "T",
      });
      await host.run();
      return envs;
    }

    const staticUsage = {
      totalTokens: 42,
      maxTokens: 100,
      percentage: 42,
      model: "claude-dedup",
    };
    const staticGetter = vi.fn(async () => staticUsage);
    const staticEnvs = await runWith(staticGetter);

    let seq = 0;
    const changingGetter = vi.fn(async () => {
      seq += 1;
      // 毎 refresh で異値を返す → dedup が抑止しない (changed=true 判定)。
      return {
        totalTokens: 42 + seq * 10,
        maxTokens: 100,
        percentage: 42 + seq * 10 > 100 ? 100 : 42 + seq * 10,
        model: "claude-dedup",
      };
    });
    const changingEnvs = await runWith(changingGetter);

    // 前提: 両 run で getContextUsage 呼び出し回数と script は同じ。
    expect(staticGetter.mock.calls.length).toBe(
      changingGetter.mock.calls.length,
    );
    // dedup 効果: 同値 side は refresh 由来の追加 emit ゼロ、異値 side は
    // (初回除く) 各 refresh で追加 emit → changing > static になる。
    // 差は 3 (3 result 由来 refresh の分)。dedup を消すと差が 0 になり fail。
    const delta = changingEnvs.length - staticEnvs.length;
    expect(delta).toBeGreaterThanOrEqual(1);
  });

  it("config.permission_mode が SDK の permissionMode に渡る (#58)", async () => {
    let captured!: Options;
    const queryFn = makeQueryFn((args: QueryArgs) => {
      captured = args.options;
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(
      { ...config, permission_mode: "plan" },
      { onState: () => {}, queryFn, now: () => "T" },
    );
    await host.run();
    expect(captured?.permissionMode).toBe("plan");
    // allowDangerouslySkipPermissions is opt-in to bypassPermissions only.
    expect(captured?.allowDangerouslySkipPermissions).toBeUndefined();
  });

  it("config.permission_mode が bypassPermissions なら allowDangerouslySkipPermissions が立つ (#58)", async () => {
    let captured!: Options;
    const queryFn = makeQueryFn((args: QueryArgs) => {
      captured = args.options;
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(
      { ...config, permission_mode: "bypassPermissions" },
      { onState: () => {}, queryFn, now: () => "T" },
    );
    await host.run();
    expect(captured?.permissionMode).toBe("bypassPermissions");
    expect(captured?.allowDangerouslySkipPermissions).toBe(true);
  });

  it("appendSystemPrompt が SDK systemPrompt.append に渡る (ADR-0026)", async () => {
    let captured!: Options;
    const queryFn = makeQueryFn((args: QueryArgs) => {
      captured = args.options;
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      appendSystemPrompt: "口調ガイド + フッター",
      now: () => "T",
    });
    await host.run();
    expect(captured?.systemPrompt).toEqual({
      type: "preset",
      preset: "claude_code",
      append: "口調ガイド + フッター",
    });
  });

  it("appendSystemPrompt を指定しなければ append フィールドは出さない", async () => {
    let captured!: Options;
    const queryFn = makeQueryFn((args: QueryArgs) => {
      captured = args.options;
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    await host.run();
    expect(captured?.systemPrompt).toEqual({
      type: "preset",
      preset: "claude_code",
    });
  });

  it("run() 前の setPermissionMode は SDK 開始時のモードを上書きする (#58)", async () => {
    let captured!: Options;
    const queryFn = makeQueryFn((args: QueryArgs) => {
      captured = args.options;
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(
      { ...config, permission_mode: "default" },
      { onState: () => {}, queryFn, now: () => "T" },
    );
    // Simulates the server after_join push arriving before the first turn.
    await host.setPermissionMode("acceptEdits");
    await host.run();
    expect(captured?.permissionMode).toBe("acceptEdits");
  });

  it("mid-session setPermissionMode は SDK の query.setPermissionMode を呼ぶ (#58)", async () => {
    const calls: string[] = [];
    let hostRef!: AgentHost;
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        // Hand a chance to flip mode while the session is open.
        await hostRef.setPermissionMode("acceptEdits");
        yield result("success", { result: "ok" });
      }
      return asQuery(gen(), async () => {}, undefined, {
        setPermissionMode: async (mode: string) => {
          calls.push(mode);
        },
      });
    });
    hostRef = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    await hostRef.run();
    expect(calls).toEqual(["acceptEdits"]);
  });

  describe("mode switch reports (#2076)", () => {
    // Runs one query; `answer` settles the oldest open switch.
    async function session(
      run: (h: { host: AgentHost; seen: () => unknown[][]; answer: (error?: Error) => void;
        ask: NonNullable<Options["canUseTool"]> }) => AsyncGenerator<SDKMessage, void>,
      options: Partial<AgentHostOptions> = {},
    ): Promise<void> {
      const envs: Envelope[] = [];
      const open: Array<(error?: Error) => void> = [];
      let host!: AgentHost;
      let finished = false;
      const seen = () => envs.splice(0).map(({ state, ext }) =>
        [state, ext?.permission_mode, ...(ext?.switch_error ? [ext.switch_error] : [])]);
      const queryFn = makeQueryFn((args: QueryArgs) => asQuery((async function* () {
        yield* run({ host, seen, answer: e => open.shift()!(e), ask: args.options.canUseTool! });
        finished = true;
        yield result("success", { result: "ok" });
      })(), async () => {}, undefined, {
        setPermissionMode: () => new Promise<void>((ok, no) => open.push(e => e ? no(e) : ok())),
      }));
      host = new AgentHost(config, { onState: e => envs.push(e), queryFn, now: () => "T", ...options });
      await host.run();
      expect(finished).toBe(true);
    }
    const status = (permissionMode: string) => msg({ type: "system", subtype: "status", permissionMode });
    const refused = (requested: string, rolled_back_to: string) =>
      ({ kind: "permission_mode", requested, reason: "control_rejected", rolled_back_to });

    it("reports an accepted mode at once, and nothing for an unchanged one", () =>
      session(async function* ({ host, seen, answer }) {
        yield status("default");
        const { state } = host;
        seen();
        const switched = host.setPermissionMode("plan");
        host.renameDisplayName("Q", 1);
        expect(seen()).toEqual([[state, "default"]]);
        answer();
        await switched;
        expect(seen()).toEqual([[state, "plan"]]);
        yield status("plan");
        const again = host.setPermissionMode("plan");
        answer();
        await again;
        expect(seen()).toEqual([]);
        yield status("default");
        expect(seen()).toEqual([[state, "default"]]);
      }));

    it("reports a refusal once, with the mode in place, but not one caused by close()", () =>
      session(async function* ({ host, seen, answer }) {
        const { state } = host;
        const early = host.setPermissionMode("auto");
        answer(new Error("no"));
        await expect(early).rejects.toThrow("no");
        expect(seen()).toEqual([[state, undefined, refused("auto", "default")]]);
        const all = Promise.allSettled((["plan", "bypassPermissions", "default"] as const)
          .map(mode => host.setPermissionMode(mode)));
        answer();
        answer(new Error("no"));
        answer();
        await all;
        host.renameDisplayName("Q", 1);
        expect(seen()).toEqual([[state, "plan"], [state, "plan", refused("bypassPermissions", "plan")],
          [state, "default"], [state, "default"]]);
        const closing = host.setPermissionMode("plan");
        void host.close();
        seen();
        answer(new Error("closed"));
        await expect(closing).rejects.toThrow("closed");
        expect(seen()).toEqual([]);
      }));

    it("ends older send approvals when the status echo is read before the answer", () =>
      session(async function* ({ host, answer }) {
        yield status("default");
        yield status("plan");
        const epoch = host.sendApprovalEpoch;
        const switched = host.setPermissionMode("default");
        yield status("default");
        answer();
        await switched;
        expect(host.sendApprovalEpoch).not.toBe(epoch);
      }));

    it("keeps waiting_permission", () => {
      const decision = deferred<{ allow: boolean }>();
      return session(async function* ({ host, seen, answer, ask }) {
        yield assistant([{ type: "tool_use", id: "t1", name: "Bash", input: {} }]);
        const asked = ask("Bash", {}, { signal: new AbortController().signal, toolUseID: "t1" } as never);
        await vi.waitFor(() => expect(host.state).toBe("waiting_permission"));
        seen();
        const switched = host.setPermissionMode("acceptEdits");
        answer();
        await switched;
        expect(seen()).toEqual([["waiting_permission", "acceptEdits"]]);
        decision.resolve({ allow: true });
        await asked;
      }, { decidePermission: () => decision.promise });
    });

    it("reports a mode chosen before the first turn, but none before run()", async () => {
      const envs: Envelope[] = [];
      const host = new AgentHost(config, { onState: e => envs.push(e),
        queryFn: scriptedQuery([]), deferQueryUntilFirstInput: true });
      await host.setPermissionMode("plan");
      expect(envs).toEqual([]);
      const running = host.run();
      await host.setPermissionMode("acceptEdits");
      expect(envs.map(e => [e.state, e.ext?.permission_mode])).toEqual([["idle", "acceptEdits"]]);
      await host.close();
      await running;
    });
  });

  it("init / status / result から ext.permission_mode と ext.fast_mode を付与する (#57)", async () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn: scriptedQuery([
        msg({
          type: "system",
          subtype: "init",
          model: "claude-x",
          cwd: "/repo",
          permissionMode: "default",
          fast_mode_state: "off",
        }),
        assistant([{ type: "text", text: "hi" }]),
        // Mid-session mode flip via /mode — SDK status message.
        msg({
          type: "system",
          subtype: "status",
          status: "requesting",
          permissionMode: "plan",
        }),
        assistant([{ type: "text", text: "after-mode" }]),
        // result carries the new fast_mode_state (cooldown only surfaces here).
        result("success", { result: "ok", fast_mode_state: "cooldown" }),
        assistant([{ type: "text", text: "next" }]),
      ]),
      now: () => "T",
    });
    await host.run();
    const thinkings = envs.filter((e) => e.state === "thinking");
    // First thinking: init values.
    expect(thinkings[0]?.ext).toMatchObject({
      permission_mode: "default",
      fast_mode: "off",
    });
    // Post-status thinking: permission_mode updated, fast_mode unchanged.
    expect(thinkings[1]?.ext).toMatchObject({
      permission_mode: "plan",
      fast_mode: "off",
    });
    // Post-result thinking: fast_mode updated to cooldown.
    expect(thinkings.at(-1)?.ext).toMatchObject({
      permission_mode: "plan",
      fast_mode: "cooldown",
    });
  });

  it("ext.permission (二軸写像) と ext.engine を付与する (ADR-0033 F1/F2)", async () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn: scriptedQuery([
        msg({
          type: "system",
          subtype: "init",
          permissionMode: "default",
        }),
        assistant([{ type: "text", text: "hi" }]),
        // Mid-session mode flip: the two-axis projection follows the mode.
        msg({
          type: "system",
          subtype: "status",
          status: "requesting",
          permissionMode: "plan",
        }),
        assistant([{ type: "text", text: "after-mode" }]),
        result("success", { result: "ok" }),
      ]),
      now: () => "T",
    });
    await host.run();
    const thinkings = envs.filter((e) => e.state === "thinking");
    expect(thinkings[0]?.ext).toMatchObject({
      engine: "claude-code",
      permission: {
        sandbox: "workspace-write",
        approval: "untrusted",
        enforcement: "mode",
      },
    });
    expect(thinkings.at(-1)?.ext).toMatchObject({
      permission: {
        sandbox: "read-only",
        approval: "on-request",
        enforcement: "mode",
      },
    });
  });

  it("CwdChanged フックで mid-session に ext.cwd を更新する (#64)", async () => {
    const envs: Envelope[] = [];
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", cwd: "/repo" });
        yield assistant([{ type: "text", text: "hi" }]);
        // Fire the registered CwdChanged hook (the host always pushes one
        // entry whose .hooks[0] is its handler).
        const cwdHook =
          args.options.hooks?.CwdChanged?.[
            args.options.hooks.CwdChanged.length - 1
          ]?.hooks[0];
        await cwdHook?.(
          {
            session_id: "s",
            transcript_path: "",
            cwd: "/repo",
            hook_event_name: "CwdChanged",
            old_cwd: "/repo",
            new_cwd: "/repo/sub",
          } as never,
          undefined,
          { signal: new AbortController().signal },
        );
        // The next state_change after the hook should carry the new cwd.
        yield assistant([{ type: "text", text: "after-cd" }]);
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn,
      now: () => "T",
    });
    await host.run();
    // First thinking still has /repo (init cwd), the post-hook thinking has /repo/sub.
    const thinkings = envs.filter((e) => e.state === "thinking");
    expect(thinkings[0]?.ext?.cwd).toBe("/repo");
    expect(thinkings.at(-1)?.ext?.cwd).toBe("/repo/sub");
  });

  it("CwdChanged フックは queryOptions.hooks のユーザ登録を保持してマージする (#64)", async () => {
    const userHookCalls: string[] = [];
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        // Run BOTH the user's hook and the host's appended hook.
        const matchers = args.options.hooks?.CwdChanged ?? [];
        for (const m of matchers) {
          for (const cb of m.hooks) {
            await cb(
              {
                session_id: "s",
                transcript_path: "",
                cwd: "/repo",
                hook_event_name: "CwdChanged",
                old_cwd: "/repo",
                new_cwd: "/repo/x",
              } as never,
              undefined,
              { signal: new AbortController().signal },
            );
          }
        }
        yield assistant([{ type: "text", text: "hi" }]);
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      queryOptions: {
        hooks: {
          CwdChanged: [
            {
              hooks: [
                async (input) => {
                  userHookCalls.push(
                    (input as { new_cwd: string }).new_cwd ?? "",
                  );
                  return {};
                },
              ],
            },
          ],
        },
      },
      now: () => "T",
    });
    await host.run();
    expect(userHookCalls).toEqual(["/repo/x"]);
  });

  it("SDK の session_id を onSessionId で報告し、変化時のみ再通知する (ADR-0014)", async () => {
    const ids: string[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onSessionId: (id) => ids.push(id),
      queryFn: scriptedQuery([
        msg({ type: "system", subtype: "init", session_id: "sess-1" }),
        // Same id: must not re-notify. A helper-built message carries none.
        msg({
          type: "assistant",
          session_id: "sess-1",
          message: { content: [] },
        }),
        assistant([{ type: "text", text: "hi" }]),
        // New id (e.g. compaction forks the session): notify again.
        result("success", { result: "ok", session_id: "sess-2" }),
      ]),
      now: () => "T",
    });
    await host.run();
    expect(ids).toEqual(["sess-1", "sess-2"]);
  });

  it("getContextUsage が reject してもセッションは正常終了する (#16)", async () => {
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield result("success", { result: "ok" });
      }
      return asQuery(
        gen(),
        async () => {},
        async () => {
          throw new Error("context usage unavailable");
        },
      );
    });
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    await expect(host.run()).resolves.toBeUndefined();
  });
});

// issue #170 (ADR-0019 F2-F4, ADR-0047, ADR-0048): task_started/
// task_progress/task_notification -> a `task` envelope via onTask, kept
// independent of state_change/KaoiroState. Real field shapes captured
// against @anthropic-ai/claude-agent-sdk@0.3.220 (see adapter.test.ts's
// sdkMessageToTask suite for the pure-mapper-level coverage); this suite
// covers host.ts's stateful task_type backfill / throttle / fail-visible
// warn layered on top.
describe("AgentHost — subagent/workflow task envelopes (issue #170)", () => {
  const taskStarted = (
    taskId: string,
    extra: Record<string, unknown> = {},
  ): SDKMessage =>
    msg({
      type: "system",
      subtype: "task_started",
      task_id: taskId,
      task_type: "local_agent",
      subagent_type: "general-purpose",
      description: "Summarize README",
      ...extra,
    });
  const taskProgress = (
    taskId: string,
    extra: Record<string, unknown> = {},
  ): SDKMessage =>
    msg({
      type: "system",
      subtype: "task_progress",
      task_id: taskId,
      usage: { total_tokens: 100, tool_uses: 1, duration_ms: 500 },
      last_tool_name: "Bash",
      ...extra,
    });
  const taskNotification = (
    taskId: string,
    extra: Record<string, unknown> = {},
  ): SDKMessage =>
    msg({
      type: "system",
      subtype: "task_notification",
      task_id: taskId,
      status: "completed",
      summary: "done",
      ...extra,
    });

  it("started -> updated -> completed が onTask を通り、agent_id/task_type が全 kind で揃う", async () => {
    const tasks: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onTask: (e) => tasks.push(e),
      queryFn: scriptedQuery([
        taskStarted("t1"),
        taskProgress("t1"),
        taskNotification("t1"),
        result("success", { result: "" }),
      ]),
      now: () => "T",
    });
    await host.run();

    expect(tasks).toHaveLength(3);
    expect(tasks.map((t) => t.type)).toEqual(["task", "task", "task"]);
    for (const t of tasks) {
      expect(t.payload).toMatchObject({
        agent_id: "test.agent",
        task_id: "t1",
        task_type: "local_agent",
      });
    }
    expect(tasks[0]!.payload).toMatchObject({
      kind: "started",
      status: "running",
    });
    expect(tasks[1]!.payload).toMatchObject({
      kind: "updated",
      status: "running",
      usage: { total_tokens: 100, tool_uses: 1, duration_ms: 500 },
      last_tool_name: "Bash",
    });
    expect(tasks[2]!.payload).toMatchObject({
      kind: "completed",
      status: "completed",
    });
  });

  it("task envelope は state_change に一切影響しない (ADR-0019 F2)", async () => {
    const states: string[] = [];
    const host = new AgentHost(config, {
      onState: (e) => states.push(e.state),
      onTask: () => {},
      queryFn: scriptedQuery([
        assistant([{ type: "text", text: "hi" }]),
        taskStarted("t1"),
        taskProgress("t1"),
        taskNotification("t1"),
        result("success", { result: "done" }),
      ]),
      now: () => "T",
    });
    await host.run();
    // system/init を含めていないため "idle" 自体は emit されない
    // (stepState の session_init ケースでのみ emit される — state.ts) —
    // ここでの主張は task_* の3件が assistant の "thinking" と result 由来
    // の "done"/"waiting_input" の間に一切割り込まないこと。
    expect(states).toEqual(["thinking", "done", "waiting_input"]);
  });

  it("task_started に task_type が無ければ warn してドロップする (ADR-0047 F2、fail-visible)", async () => {
    const tasks: Envelope[] = [];
    const warnings: string[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onTask: (e) => tasks.push(e),
      warn: (m) => warnings.push(m),
      queryFn: scriptedQuery([
        taskStarted("t1", { task_type: undefined }),
        result("success", { result: "" }),
      ]),
      now: () => "T",
    });
    await host.run();
    expect(tasks).toHaveLength(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("t1");
  });

  it("task_started を経ていない task_id への task_progress/task_notification は warn してドロップする(カウントを狂わせない)", async () => {
    const tasks: Envelope[] = [];
    const warnings: string[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onTask: (e) => tasks.push(e),
      warn: (m) => warnings.push(m),
      queryFn: scriptedQuery([
        taskProgress("ghost"),
        taskNotification("ghost"),
        result("success", { result: "" }),
      ]),
      now: () => "T",
    });
    await host.run();
    expect(tasks).toHaveLength(0);
    expect(warnings).toHaveLength(2);
  });

  it("completed 後は task_id がキャッシュから消え、再度 task_progress/task_notification が来ても warn してドロップする", async () => {
    const tasks: Envelope[] = [];
    const warnings: string[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onTask: (e) => tasks.push(e),
      warn: (m) => warnings.push(m),
      queryFn: scriptedQuery([
        taskStarted("t1"),
        taskNotification("t1"),
        // late/duplicate notification for the same, now-completed task_id.
        taskNotification("t1"),
        result("success", { result: "" }),
      ]),
      now: () => "T",
    });
    await host.run();
    expect(tasks).toHaveLength(2); // started, completed — NOT the duplicate
    expect(warnings).toHaveLength(1);
  });

  it("M2 fix-round (2026-08-09): 未知 status の task_notification でもキャッシュを閉じ、以降の task_progress はゾンビ再開しない", async () => {
    const tasks: Envelope[] = [];
    const warnings: string[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onTask: (e) => tasks.push(e),
      warn: (m) => warnings.push(m),
      queryFn: scriptedQuery([
        taskStarted("t1"),
        taskNotification("t1", { status: "killed" }),
        // 未知 status の notification (terminal) の直後に届く late progress
        // — 既に completed 済みの task_id を再開させてはならない。
        taskProgress("t1"),
        result("success", { result: "" }),
      ]),
      now: () => "T",
    });
    await host.run();
    // started, completed(status=failed) の 2 件のみ — 後続 progress は
    // ドロップされ onTask を呼ばない(ゾンビ再開なし)。
    expect(tasks).toHaveLength(2);
    expect(tasks[1]!.payload).toMatchObject({
      kind: "completed",
      status: "failed",
    });
    // host.ts の raw_status 警告 + adapter 側で消費済みの unknown task_id
    // 警告の 2 件。
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("status=killed");
    expect(warnings[1]).toContain("t1");
  });

  it("task_updated (ADR-0019 対象外) は warn も onTask もせず、未知の task_* だけ warn する", async () => {
    const tasks: Envelope[] = [];
    const warnings: string[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onTask: (e) => tasks.push(e),
      warn: (m) => warnings.push(m),
      queryFn: scriptedQuery([
        taskStarted("t1"),
        msg({
          type: "system",
          subtype: "task_updated",
          task_id: "t1",
          patch: { status: "killed" },
        }),
        msg({ type: "system", subtype: "task_future", task_id: "t1" }),
        taskNotification("t1"),
        result("success", { result: "" }),
      ]),
      now: () => "T",
    });
    await host.run();
    expect(tasks).toHaveLength(2); // started, completed — task_updated skipped
    expect(warnings).toEqual([expect.stringContaining("subtype=task_future")]);
  });

  it("throttle: 間隔内の task_progress は間引かれ、間隔経過後の変化ありは通る (ADR-0048 F2)", async () => {
    let clock = 0;
    const tasks: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onTask: (e) => tasks.push(e),
      queryFn: scriptedQuery([
        taskStarted("t1"),
        taskProgress("t1", {
          usage: { total_tokens: 100, tool_uses: 1, duration_ms: 100 },
        }),
        taskProgress("t1", {
          usage: { total_tokens: 150, tool_uses: 1, duration_ms: 200 },
        }),
        taskProgress("t1", {
          usage: { total_tokens: 900, tool_uses: 1, duration_ms: 3200 },
        }),
        result("success", { result: "" }),
      ]),
      now: () => "T",
      nowMs: () => clock,
    });
    // scriptedQuery yields synchronously; advance the injected clock by
    // hand between what would be message arrivals is not possible from
    // outside run() here — instead this test pins clock=0 throughout,
    // which exercises the "still within the interval" throttle branch:
    // only the FIRST progress (unthrottled, no prior entry) should emit.
    await host.run();
    const updated = tasks.filter((t) => t.payload.kind === "updated");
    expect(updated).toHaveLength(1);
    expect(updated[0]!.payload).toMatchObject({
      usage: { total_tokens: 100, tool_uses: 1, duration_ms: 100 },
    });
  });

  it("throttle: 間隔経過後は last_tool_name の変化だけでも通る", async () => {
    let clock = 0;
    const tasks: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onTask: (e) => tasks.push(e),
      queryFn: makeQueryFn(() => {
        async function* gen(): AsyncGenerator<SDKMessage, void> {
          yield taskStarted("t1");
          yield taskProgress("t1", { last_tool_name: "Bash" });
          // MIN_TASK_UPDATE_INTERVAL_MS in host.ts (not exported — private
          // module constant); duplicated here deliberately rather than
          // importing, matching this file's existing style for other
          // host.ts-internal constants (e.g. PENDING_UPLOAD_TTL_MS is
          // exported since tests need it directly; this one isn't, so a
          // value comfortably past the 3s floor is used instead of the
          // exact constant to avoid a magic-number coupling that silently
          // desyncs if host.ts's threshold changes).
          clock += 5_000;
          yield taskProgress("t1", {
            last_tool_name: "Read",
            usage: { total_tokens: 100, tool_uses: 1, duration_ms: 100 }, // same tokens as before
          });
          yield result("success", { result: "" });
        }
        return asQuery(gen());
      }),
      now: () => "T",
      nowMs: () => clock,
    });
    await host.run();
    const updated = tasks.filter((t) => t.payload.kind === "updated");
    expect(updated).toHaveLength(2);
    expect(updated[1]!.payload).toMatchObject({ last_tool_name: "Read" });
  });

  it("completed は throttle の影響を受けず常に即時発行される", async () => {
    let clock = 0;
    const tasks: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onTask: (e) => tasks.push(e),
      queryFn: scriptedQuery([
        taskStarted("t1"),
        taskProgress("t1"),
        // clock never advances — completed must still emit despite being
        // "immediately after" a just-emitted update, unlike a 2nd progress
        // tick which would be throttled at the same clock value.
        taskNotification("t1"),
        result("success", { result: "" }),
      ]),
      now: () => "T",
      nowMs: () => clock,
    });
    await host.run();
    expect(tasks.map((t) => t.payload.kind)).toEqual([
      "started",
      "updated",
      "completed",
    ]);
  });

  it("workflow_name / description / skip_transcript を中継し、summary は送らない", async () => {
    const tasks: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onTask: (e) => tasks.push(e),
      queryFn: scriptedQuery([
        taskStarted("t1", {
          task_type: "local_workflow",
          subagent_type: undefined,
          workflow_name: "spec",
          skip_transcript: true,
        }),
        taskNotification("t1", { summary: "workflow finished" }),
        result("success", { result: "" }),
      ]),
      now: () => "T",
    });
    await host.run();
    expect(tasks[0]!.payload).toMatchObject({
      task_type: "local_workflow",
      workflow_name: "spec",
      skip_transcript: true,
    });
    expect(tasks[0]!.payload).not.toHaveProperty("subagent_type");
    expect(tasks[1]!.payload).toMatchObject({
      task_type: "local_workflow",
      workflow_name: "spec",
    });
    expect(tasks[1]!.payload).not.toHaveProperty("summary");
  });

  const call = (id: string, name: string, input: unknown, session = "s"): SDKMessage =>
    msg({ type: "assistant", session_id: session, message: { content: [{ type: "tool_use", id, name, input }] } });
  const command = (taskId: string, callId: string, extra: Record<string, unknown> = {}): SDKMessage =>
    taskStarted(taskId, { task_type: "local_bash", tool_use_id: callId, description: "cat SECRET-CMD", ...extra });
  const payloads = async (...messages: SDKMessage[]): Promise<Array<Record<string, unknown>>> => {
    const tasks: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onTask: (e) => tasks.push(e),
      queryFn: scriptedQuery([...messages, result("success", { result: "" })]),
      now: () => "T",
    });
    await host.run();
    return tasks.map((t) => t.payload as Record<string, unknown>);
  };

  it("never sends a command line or the text of progress and terminal messages (issue #805)", async () => {
    const sent = await payloads(
      call("c1", "Bash", { command: "cat SECRET-CMD" }),
      command("t1", "c1"),
      taskNotification("t1", { summary: "cat SECRET-CMD" }),
      taskStarted("t2", { description: "child work" }),
      taskProgress("t2", { description: "Running SECRET-CHILD", summary: "SECRET-PROGRESS" }),
      taskNotification("t2", { summary: "SECRET-END" }),
    );
    expect(sent).toHaveLength(5);
    expect(JSON.stringify(sent)).not.toContain("SECRET");
    expect(sent[0]).not.toHaveProperty("description");
    expect(sent[3]).toMatchObject({ kind: "updated", description: "child work" });
  });

  it("titles a command with the description the agent wrote on its Bash or Monitor call", async () => {
    const sent = await payloads(
      call("c1", "Bash", { command: "x", description: "wait for CI" }),
      command("t1", "c1"),
      call("c2", "Monitor", { command: "x", description: "watch the log" }),
      command("t2", "c2"),
      msg({ type: "assistant", parent_tool_use_id: "agent", message: {
        content: [{ type: "tool_use", id: "c3", name: "Bash", input: { description: "inner" } }] } }),
      command("t3", "c3"),
      call("c4", "Bash", { description: "new kind" }),
      command("t4", "c4", { task_type: "local_mystery" }),
    );
    expect(sent.map((p) => p.description)).toEqual(["wait for CI", "watch the log", "inner", "new kind"]);
  });

  it("gives each command only the description of its own call", async () => {
    const sent = await payloads(
      call("c1", "Bash", { description: "first" }),
      call("c2", "Bash", { description: "second" }),
      command("t1", "unknown"),
      command("t2", "c2"),
      command("t3", "c1"),
    );
    expect(sent.map((p) => p.description)).toEqual([undefined, "second", "first"]);
  });

  it.each([
    ["no call was seen", [command("t1", "unknown")]],
    ["the task type is unknown", [command("t1", "c1", { task_type: "local_mystery" })]],
    ["the description is blank", [call("c1", "Bash", { description: "  " }), command("t1", "c1")]],
    ["the call is another tool", [call("c1", "Read", { description: "read" }), command("t1", "c1")]],
    ["the result arrived first", [call("c1", "Bash", { description: "old" }),
      user([{ type: "tool_result", tool_use_id: "c1" }]), command("t1", "c1")]],
    ["a subagent's result arrived first", [call("c1", "Bash", { description: "old" }),
      msg({ type: "user", parent_tool_use_id: "agent", message: {
        content: [{ type: "tool_result", tool_use_id: "c1" }] } }), command("t1", "c1")]],
    ["the description was already used", [call("c1", "Bash", { description: "once" }),
      command("t0", "c1"), command("t1", "c1")]],
    ["the session changed", [call("c1", "Bash", { description: "old" }, "s1"),
      msg({ type: "system", subtype: "init", session_id: "s2" }), command("t1", "c1")]],
  ] as Array<[string, SDKMessage[]]>)("sends no description for a command when %s", async (_why, messages) => {
    const sent = await payloads(...messages);
    expect(sent.at(-1)).toMatchObject({ task_id: "t1", kind: "started" });
    expect(sent.at(-1)).not.toHaveProperty("description");
  });

  it("keeps the title and the housekeeping mark decided at task_started until the end", async () => {
    const sent = await payloads(
      taskStarted("t1", { ambient: true, skip_transcript: false }),
      taskProgress("t1", { description: "Running something else" }),
      taskNotification("t1", { skip_transcript: false }),
    );
    expect(sent.map((p) => p.skip_transcript)).toEqual([true, true, true]);
    expect(sent.map((p) => p.description)).toEqual(["Summarize README", "Summarize README", undefined]);
  });

  it("keeps what a running task sends when the session ID changes", async () => {
    const sent = await payloads(
      taskStarted("t1", { session_id: "s1", ambient: true }),
      msg({ type: "system", subtype: "init", session_id: "s2" }),
      taskProgress("t1", { session_id: "s2" }),
    );
    expect(sent.at(-1)).toMatchObject({ kind: "updated", description: "Summarize README", skip_transcript: true });
  });

  it("onTask 未指定なら task envelope は静かに無視される(他の onXxx と同じ既定)", async () => {
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn: scriptedQuery([
        taskStarted("t1"),
        taskNotification("t1"),
        result("success", { result: "" }),
      ]),
      now: () => "T",
    });
    await expect(host.run()).resolves.toBeUndefined();
  });
});

describe("AgentHost — SDK notification reply origin", () => {
  it("does not hold the next input for a foreground Bash task completion", async () => {
    const starts: string[] = [];
    const queryFn = makeQueryFn(({ prompt, options }) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        const input = prompt[Symbol.asyncIterator]();
        await input.next();
        const signal = { signal: new AbortController().signal };
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({ hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1", prompt: "first" } as never, undefined, signal);
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        yield msg({ type: "system", subtype: "task_started", session_id: "s", task_id: "foreground", task_type: "local_bash", is_backgrounded: false });
        yield msg({ type: "system", subtype: "task_notification", session_id: "s", task_id: "foreground", status: "completed", summary: "done" });
        yield result("success", { result: "first done" });
        await input.next();
        yield result("success", { result: "second done" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, { onState: () => {}, queryFn, onTurnStart: ({ turnToken }) => starts.push(turnToken) });
    const running = host.run();
    try {
      await host.send("first");
      await host.send("second");
      await vi.waitFor(() => expect(starts).toHaveLength(2), { timeout: 1000 });
    } finally { host.close(); await running; }
  });
  it("does not reuse a retired root prompt ID for an independent notification", async () => {
    const starts: string[] = [];
    const ends: string[] = [];
    let host!: AgentHost;
    const queryFn = makeQueryFn(({ prompt, options }) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        await prompt[Symbol.asyncIterator]().next();
        const hooks = options.hooks!;
        const signal = { signal: new AbortController().signal };
        await hooks.UserPromptSubmit!.at(-1)!.hooks[0]!({ hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "reused", prompt: "launch" } as never, undefined, signal);
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        yield msg({ type: "system", subtype: "task_started", session_id: "s", task_id: "task", task_type: "local_bash", is_backgrounded: true });
        yield result("success", { result: "WAITING" });
        yield msg({ type: "system", subtype: "task_notification", session_id: "s", task_id: "task", tool_use_id: "parent", status: "completed", output_file: "/tmp/task", summary: "done" });
        await hooks.UserPromptSubmit!.at(-1)!.hooks[0]!({ hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "reused", prompt: "<task-notification><task-id>task</task-id><tool-use-id>parent</tool-use-id><status>completed</status><output-file>/tmp/task</output-file><summary>done</summary></task-notification>" } as never, undefined, signal);
        await hooks.PreToolUse!.at(-1)!.hooks[0]!({ hook_event_name: "PreToolUse", session_id: "s", prompt_id: "reused", tool_name: INTER_AGENT_TOOL_FQN, tool_use_id: "late" } as never, "late", signal);
        yield result("success", { result: "late", origin: { kind: "task-notification" } });
      }
      return asQuery(gen());
    });
    host = new AgentHost(config, { onState: () => {}, queryFn, onTurnStart: ({ turnToken }) => starts.push(turnToken), onTurnEnd: ({ turnToken }) => { if (turnToken) ends.push(turnToken); } });
    await host.run("launch");
    const pending = host.toolOrigins.resolveBound("late");
    host.close();
    expect(starts).toHaveLength(1);
    expect(ends).toEqual(starts);
    expect(await pending).toBeUndefined();
  });
  it.each([true, false])("folds a validated same-ID notification into T2 (valid=%s)", async (valid) => {
    const starts: string[] = [];
    const ends: string[] = [];
    let host!: AgentHost;
    let laterCall: Promise<unknown> | undefined;
    const hookSignal = { signal: new AbortController().signal };
    const queryFn = makeQueryFn(({ prompt, options }) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        const input = prompt[Symbol.asyncIterator]();
        expect((await input.next()).done).toBe(false);
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1", prompt: "launch",
        } as never, undefined, hookSignal);
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        yield msg({ type: "system", subtype: "task_started", session_id: "s", task_id: "task", task_type: "local_bash", is_backgrounded: true });
        yield result("success", { result: "WAITING" });
        expect((await input.next()).done).toBe(false);
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p2", prompt: "next",
        } as never, undefined, hookSignal);
        await options.hooks!.PreToolUse!.at(-1)!.hooks[0]!({
          hook_event_name: "PreToolUse", session_id: "s", prompt_id: "p2", tool_name: INTER_AGENT_TOOL_FQN, tool_use_id: "before-fold",
        } as never, "before-fold", hookSignal);
        if (valid) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        yield msg({ type: "system", subtype: "task_notification", session_id: "s", task_id: "task", tool_use_id: "parent", status: "completed", output_file: "/tmp/task", summary: "done" });
        if (valid) {
          try { await vi.advanceTimersByTimeAsync(11_000); }
          finally { vi.useRealTimers(); }
        }
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p2",
          prompt: `<task-notification><task-id>task</task-id><tool-use-id>parent</tool-use-id><status>completed</status><output-file>/tmp/task</output-file><summary>${valid ? "done" : "forged"}</summary></task-notification>`,
        } as never, undefined, hookSignal);
        await options.hooks!.PreToolUse!.at(-1)!.hooks[0]!({
          hook_event_name: "PreToolUse", session_id: "s", prompt_id: "p2", tool_name: INTER_AGENT_TOOL_FQN, tool_use_id: "after-fold",
        } as never, "after-fold", hookSignal);
        expect((await host.toolOrigins.resolveBound("before-fold"))?.token).toBe(starts[1]);
        laterCall = host.toolOrigins.resolveBound("after-fold");
        yield result("success", { result: "next" });
      }
      return asQuery(gen());
    });
    host = new AgentHost(config, {
      onState: () => {}, queryFn,
      onTurnStart: ({ turnToken }) => starts.push(turnToken),
      onTurnEnd: ({ turnToken }) => { if (turnToken) ends.push(turnToken); },
    });
    const running = host.run();
    await host.send("launch");
    await host.send("next");
    await running;
    host.close();
    expect(starts).toHaveLength(2);
    expect(ends).toEqual(starts);
    expect((await laterCall as { token?: string } | undefined)?.token).toBe(valid ? starts[1] : undefined);
  });
  it.each([
    { taskType: "local_bash", notification: "<task-notification>\n<task-id>task-1</task-id>\n<tool-use-id>parent-1</tool-use-id>\n<status>completed</status>\n<output-file>/tmp/task-1</output-file>\n<summary>done</summary>\n</task-notification>" },
    { taskType: "local_agent", notification: "<task-notification>\n<task-id>task-1</task-id>\n<tool-use-id>parent-1</tool-use-id>\n<status>completed</status>\n<summary>Agent finished</summary>\n<note>may resume</note>\n<result>done</result>\n</task-notification>" },
  ])("admits $taskType notification at its prompt hook and binds only its root tool call", async ({ taskType, notification }) => {
    const tokens: Array<{ token: string; kind: string | undefined }> = [];
    const ended: string[] = [];
    let childOrigin: Promise<unknown> | undefined;
    let host!: AgentHost;
    const queryFn = makeQueryFn(({ prompt, options }) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        const first = await prompt[Symbol.asyncIterator]().next();
        expect(first.done).toBe(false);
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s1", prompt_id: "p1", prompt: "launch",
        } as never, undefined, { signal: new AbortController().signal });
        yield msg({ type: "system", subtype: "init", session_id: "s1" });
        yield msg({ type: "system", subtype: "task_started", session_id: "s1", task_id: "task-1", task_type: taskType, is_backgrounded: true });
        yield result("success", { result: "WAITING" });
        yield msg({ type: "system", subtype: "task_notification", session_id: "s1", task_id: "task-1", tool_use_id: "parent-1", status: "completed", output_file: "/tmp/task-1", summary: "done" });
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s1", prompt_id: "p2", prompt: notification,
        } as never, undefined, { signal: new AbortController().signal });
        await options.hooks!.PreToolUse!.at(-1)!.hooks[0]!({
          hook_event_name: "PreToolUse", session_id: "s1", prompt_id: "p2", tool_name: INTER_AGENT_TOOL_FQN, tool_use_id: "call-2",
        } as never, "call-2", { signal: new AbortController().signal });
        const origin = await host.toolOrigins.resolveBound("call-2");
        expect(origin?.token).toBe(tokens.at(-1)?.token);
        expect(origin?.token).not.toBe(tokens[0]?.token);
        await options.hooks!.PreToolUse!.at(-1)!.hooks[0]!({
          hook_event_name: "PreToolUse", session_id: "s1", prompt_id: "p2", agent_id: "child", tool_name: INTER_AGENT_TOOL_FQN, tool_use_id: "child-call",
        } as never, "child-call", { signal: new AbortController().signal });
        childOrigin = host.toolOrigins.resolveBound("child-call");
        yield result("success", { result: "sent", origin: { kind: "task-notification" } });
      }
      return asQuery(gen());
    });
    host = new AgentHost(config, {
      onState: () => {}, queryFn,
      onTurnStart: ({ turnToken, kind }) => tokens.push({ token: turnToken, kind }),
      onTurnEnd: ({ turnToken }) => { if (turnToken) ended.push(turnToken); },
    });
    await host.run("launch");
    expect(tokens.map(({ kind }) => kind)).toEqual([undefined, "sdk_notification"]);
    expect(ended).toEqual(tokens.map(({ token }) => token));
    expect(await childOrigin).toBeUndefined();
  });

  it.each([
    { shape: "omitted", outputFile: "", admitted: true },
    { shape: "exact", outputFile: "<output-file>/tmp/task-1</output-file>", admitted: true },
    { shape: "different path", outputFile: "<output-file>/tmp/other</output-file>", admitted: false },
    { shape: "empty", outputFile: "<output-file></output-file>", admitted: false },
    { shape: "duplicate", outputFile: "<output-file>/tmp/task-1</output-file><output-file>/tmp/task-1</output-file>", admitted: false },
    { shape: "malformed", outputFile: "<output-file>/tmp/task-1", admitted: false },
    { shape: "missing SDK path", outputFile: "", frameOutputFile: "", admitted: false },
    { shape: "different session", outputFile: "", hookSession: "s2", admitted: false },
    { shape: "different parent tool", outputFile: "", hookToolUseId: "other", admitted: false },
  ])("matches Agent notification output-file shape: $shape", async ({ outputFile, frameOutputFile, hookSession, hookToolUseId, admitted }) => {
    const starts: string[] = [];
    let bound: Promise<unknown> | undefined;
    const signal = { signal: new AbortController().signal };
    const queryFn = makeQueryFn(({ prompt, options }) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        await prompt[Symbol.asyncIterator]().next();
        yield msg({ type: "system", subtype: "init", session_id: "s1" });
        yield msg({ type: "system", subtype: "task_started", session_id: "s1", task_id: "task-1", task_type: "local_agent", is_backgrounded: true });
        yield result("success", { result: "WAITING" });
        yield msg({ type: "system", subtype: "task_notification", session_id: "s1", task_id: "task-1", tool_use_id: "parent-1", status: "completed", output_file: frameOutputFile ?? "/tmp/task-1", summary: "done" });
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: hookSession ?? "s1", prompt_id: "notification",
          prompt: `<task-notification><task-id>task-1</task-id><tool-use-id>${hookToolUseId ?? "parent-1"}</tool-use-id>${outputFile}<status>completed</status><summary>Agent finished</summary><result>done</result></task-notification>`,
        } as never, undefined, signal);
        await options.hooks!.PreToolUse!.at(-1)!.hooks[0]!({
          hook_event_name: "PreToolUse", session_id: hookSession ?? "s1", prompt_id: "notification",
          tool_name: INTER_AGENT_TOOL_FQN, tool_use_id: "root-call",
        } as never, "root-call", signal);
        bound = host.toolOrigins.resolveBound("root-call");
        yield result("success", { result: "done", origin: { kind: "task-notification" } });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, { onState: () => {}, queryFn, onTurnStart: ({ turnToken }) => starts.push(turnToken) });
    await host.run("launch");
    host.close();
    expect(starts).toHaveLength(admitted ? 2 : 1);
    expect((await bound as { token?: string } | undefined)?.token).toBe(admitted ? starts[1] : undefined);
  });

  it("does not let a late notification result retire an already yielded wrapper input", async () => {
    const starts: string[] = [];
    const ends: string[] = [];
    const freezes: string[] = [];
    const queryFn = makeQueryFn(({ prompt, options }) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        const input = prompt[Symbol.asyncIterator]();
        expect((await input.next()).done).toBe(false);
        yield msg({ type: "system", subtype: "task_started", session_id: "s", task_id: "task", task_type: "local_bash", is_backgrounded: true });
        yield result("success", { result: "first" });
        expect((await input.next()).done).toBe(false);
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "wrapper", prompt: "second",
        } as never, undefined, { signal: new AbortController().signal });
        yield msg({ type: "system", subtype: "task_notification", session_id: "s", task_id: "task", tool_use_id: "parent", status: "completed", output_file: "/tmp/task", summary: "done" });
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "notification", prompt: "<task-notification><task-id>task</task-id><tool-use-id>parent</tool-use-id><status>completed</status><output-file>/tmp/task</output-file><summary>done</summary></task-notification>",
        } as never, undefined, { signal: new AbortController().signal });
        yield result("success", { result: "late", origin: { kind: "task-notification" } });
        expect(starts).toHaveLength(2);
        expect(ends).toHaveLength(1);
        yield result("success", { result: "second" });
        expect(ends).toHaveLength(1);
        expect(freezes).toEqual([starts[1]]);
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, {
      onState: () => {}, queryFn,
      onTurnStart: ({ turnToken }) => starts.push(turnToken),
      onTurnEnd: ({ turnToken }) => { if (turnToken) ends.push(turnToken); },
      onAdmissionFailStop: ({ turnToken }) => { if (turnToken !== undefined) freezes.push(turnToken); },
    });
    const running = host.run();
    await host.send("first");
    await host.send("second");
    await running;
    host.close();
    expect(ends).toEqual(starts);
  });

  it("stops admission when a rejected foreign notification has an originless result", async () => {
    const starts: string[] = [];
    const ends: Array<{ token: string; error?: string }> = [];
    const freezes: string[] = [];
    const hookSignal = { signal: new AbortController().signal };
    const queryFn = makeQueryFn(({ prompt, options }) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        const input = prompt[Symbol.asyncIterator]();
        expect((await input.next()).done).toBe(false);
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1", prompt: "launch",
        } as never, undefined, hookSignal);
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        yield msg({ type: "system", subtype: "task_started", session_id: "s", task_id: "task", task_type: "local_bash", is_backgrounded: true });
        yield result("success", { result: "WAITING" });
        expect((await input.next()).done).toBe(false);
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p2", prompt: "next",
        } as never, undefined, hookSignal);
        yield msg({ type: "system", subtype: "task_notification", session_id: "s", task_id: "task", tool_use_id: "parent", status: "completed", output_file: "/tmp/task", summary: "done" });
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "foreign",
          prompt: "<task-notification><task-id>task</task-id><tool-use-id>parent</tool-use-id><status>completed</status><output-file>/tmp/task</output-file><summary>done</summary></task-notification>",
        } as never, undefined, hookSignal);
        yield result("success", { result: "owner unknown" });
        expect(ends).toEqual([{ token: starts[0] }]);
        expect(freezes).toEqual([starts[1]]);
        yield msg({ type: "system", subtype: "init", session_id: "new-session" });
        yield result("success", { result: "late unowned result" });
        expect(ends).toEqual([{ token: starts[0] }]);
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, {
      onState: () => {}, queryFn,
      onTurnStart: ({ turnToken }) => starts.push(turnToken),
      onTurnEnd: ({ turnToken, error }) => { if (turnToken) ends.push({ token: turnToken, ...(error?.detail ? { error: error.detail } : {}) }); },
      onAdmissionFailStop: ({ turnToken }) => { if (turnToken !== undefined) freezes.push(turnToken); },
    });
    const running = host.run();
    await host.send("launch");
    await host.send("next");
    await running;
    expect(starts).toHaveLength(2);
    expect(ends).toHaveLength(2);
    expect(ends[1]?.token).toBe(starts[1]);
    expect(ends[1]?.error).toContain("SDK stream ended");
    await expect(host.send("third")).rejects.toThrow();
  });
});

describe("AgentHost — permission", () => {
  it("decidePermission が waiting_permission→tool_running を駆動する(allow)", async () => {
    const states: string[] = [];
    let toolResultYielded = false;
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield assistant([
          { type: "tool_use", id: "tu_1", name: "Read", input: {} },
        ]);
        const decision = (await args.options.canUseTool!(
          "Read",
          {},
          {} as never,
        ))!;
        if (decision.behavior === "allow") {
          toolResultYielded = true;
          yield user([
            { type: "tool_result", tool_use_id: "tu_1", content: "ok" },
          ]);
        }
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });

    const host = new AgentHost(config, {
      onState: (e) => states.push(e.state),
      decidePermission: () => ({ allow: true }),
      queryFn,
      now: () => "T",
    });
    await host.run();

    expect(toolResultYielded).toBe(true);
    const wpIdx = states.indexOf("waiting_permission");
    expect(wpIdx).toBeGreaterThanOrEqual(0);
    expect(states[wpIdx + 1]).toBe("tool_running");
  });

  it("decider 未配線なら fail-closed で deny する", async () => {
    let behavior = "";
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield assistant([
          { type: "tool_use", id: "tu_1", name: "Read", input: {} },
        ]);
        const decision = (await args.options.canUseTool!(
          "Read",
          {},
          {} as never,
        ))!;
        behavior = decision.behavior;
        yield result("success", { result: "x" });
      }
      return asQuery(gen());
    });

    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    await host.run();
    expect(behavior).toBe("deny");
  });

  it("setPendingPermission で state_change(waiting_permission) の ext に pending_permission が乗る (ADR-0022)", async () => {
    const states: { state: string; ext: Record<string, unknown> }[] = [];
    const pendingRecord = {
      request_id: "req-x",
      tool_name: "Read",
      input: { path: "a.ts" },
      ts: "T",
    };

    let hostRef!: AgentHost;
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield assistant([
          { type: "tool_use", id: "tu_1", name: "Read", input: {} },
        ]);
        const decision = (await args.options.canUseTool!(
          "Read",
          {},
          {} as never,
        ))!;
        expect(decision.behavior).toBe("allow");
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });

    hostRef = new AgentHost(config, {
      onState: (e) => states.push({ state: e.state, ext: e.ext }),
      // Mimic the broker's wiring: stamp pending sync inside decide, then
      // resolve. The order is critical (ADR-0022 F3): the state_change
      // emitted by host's #apply MUST already carry ext.pending_permission.
      decidePermission: () => {
        hostRef.setPendingPermission(pendingRecord);
        // Broker would normally clear pending on resolve; replicate that
        // through the host helper since the test's decider stands in.
        queueMicrotask(() => hostRef.setPendingPermission(null));
        return { allow: true };
      },
      queryFn,
      now: () => "T",
    });

    await hostRef.run();

    const wp = states.find((s) => s.state === "waiting_permission");
    expect(wp).toBeDefined();
    expect(wp!.ext).toMatchObject({ pending_permission: pendingRecord });

    // The follow-up state_change must NOT carry pending_permission anymore.
    const trIdx = states.findIndex((s) => s.state === "tool_running");
    expect(trIdx).toBeGreaterThanOrEqual(0);
    expect(states[trIdx]!.ext).not.toHaveProperty("pending_permission");
  });
});

describe("AgentHost — send_to_agent auto-allow (issue #165, ADR-0044 F2 追補)", () => {
  it("interAgentAutoAllow が true を返す (conversation_id, to) は decidePermission を経由せず allow する", async () => {
    let decideCalled = false;
    const states: string[] = [];
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield assistant([
          {
            type: "tool_use",
            id: "tu_1",
            name: INTER_AGENT_TOOL_FQN,
            input: { conversation_id: "cid-1", to: "peer-x" },
          },
        ]);
        const decision = (await args.options.canUseTool!(
          INTER_AGENT_TOOL_FQN,
          { conversation_id: "cid-1", to: "peer-x" },
          {} as never,
        ))!;
        expect(decision.behavior).toBe("allow");
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });

    const host = new AgentHost(config, {
      onState: (e) => states.push(e.state),
      decidePermission: () => {
        decideCalled = true;
        return { allow: true };
      },
      interAgentAutoAllow: (conversationId, to) =>
        conversationId === "cid-1" && to === "peer-x",
      queryFn,
      now: () => "T",
    });
    await host.run();

    expect(decideCalled).toBe(false);
    expect(states).not.toContain("waiting_permission");
  });

  it("interAgentAutoAllow が false を返す conversation_id は通常どおり decidePermission を経由する", async () => {
    let decideCalled = false;
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield assistant([
          {
            type: "tool_use",
            id: "tu_1",
            name: INTER_AGENT_TOOL_FQN,
            input: { conversation_id: "cid-2", to: "peer-x" },
          },
        ]);
        const decision = (await args.options.canUseTool!(
          INTER_AGENT_TOOL_FQN,
          { conversation_id: "cid-2", to: "peer-x" },
          {} as never,
        ))!;
        expect(decision.behavior).toBe("allow");
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });

    const host = new AgentHost(config, {
      onState: () => {},
      decidePermission: () => {
        decideCalled = true;
        return { allow: true };
      },
      // Whitelisted under a DIFFERENT conversation_id only.
      interAgentAutoAllow: (conversationId, to) =>
        conversationId === "cid-1" && to === "peer-x",
      queryFn,
      now: () => "T",
    });
    await host.run();

    expect(decideCalled).toBe(true);
  });

  it(
    "issue #165 review round 3 (ふじ M2): 同一 conversation_id でも to が " +
      "異なれば decidePermission を経由する (unknown_agent reject 後の to " +
      "差し替えが dialog を飛ばさない)",
    async () => {
      let decideCalled = false;
      const queryFn = makeQueryFn((args: QueryArgs) => {
        async function* gen(): AsyncGenerator<SDKMessage, void> {
          yield assistant([
            {
              type: "tool_use",
              id: "tu_1",
              name: INTER_AGENT_TOOL_FQN,
              input: { conversation_id: "cid-1", to: "peer-y" },
            },
          ]);
          const decision = (await args.options.canUseTool!(
            INTER_AGENT_TOOL_FQN,
            { conversation_id: "cid-1", to: "peer-y" },
            {} as never,
          ))!;
          expect(decision.behavior).toBe("allow");
          yield result("success", { result: "ok" });
        }
        return asQuery(gen());
      });

      const host = new AgentHost(config, {
        onState: () => {},
        decidePermission: () => {
          decideCalled = true;
          return { allow: true };
        },
        // Whitelisted for cid-1 but only paired with peer-x, not peer-y.
        interAgentAutoAllow: (conversationId, to) =>
          conversationId === "cid-1" && to === "peer-x",
        queryFn,
        now: () => "T",
      });
      await host.run();

      expect(decideCalled).toBe(true);
    },
  );

  it("新規 conversation (conversation_id 省略) の最初の送信は必ず decidePermission を経由する", async () => {
    let decideCalled = false;
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield assistant([
          {
            type: "tool_use",
            id: "tu_1",
            name: INTER_AGENT_TOOL_FQN,
            input: { to: "peer-x" },
          },
        ]);
        const decision = (await args.options.canUseTool!(
          INTER_AGENT_TOOL_FQN,
          { to: "peer-x" },
          {} as never,
        ))!;
        expect(decision.behavior).toBe("allow");
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });

    const host = new AgentHost(config, {
      onState: () => {},
      decidePermission: () => {
        decideCalled = true;
        return { allow: true };
      },
      // Would auto-allow any string conversation_id/to pair — but no
      // conversation_id is present.
      interAgentAutoAllow: () => true,
      queryFn,
      now: () => "T",
    });
    await host.run();

    expect(decideCalled).toBe(true);
  });

  it("interAgentAutoAllow 未配線なら send_to_agent も通常どおり decidePermission を経由する", async () => {
    let decideCalled = false;
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield assistant([
          {
            type: "tool_use",
            id: "tu_1",
            name: INTER_AGENT_TOOL_FQN,
            input: { conversation_id: "cid-1", to: "peer-x" },
          },
        ]);
        const decision = (await args.options.canUseTool!(
          INTER_AGENT_TOOL_FQN,
          { conversation_id: "cid-1", to: "peer-x" },
          {} as never,
        ))!;
        expect(decision.behavior).toBe("allow");
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });

    const host = new AgentHost(config, {
      onState: () => {},
      decidePermission: () => {
        decideCalled = true;
        return { allow: true };
      },
      queryFn,
      now: () => "T",
    });
    await host.run();

    expect(decideCalled).toBe(true);
  });

  it("他ツールでは interAgentAutoAllow が真を返しても無視され decidePermission を経由する", async () => {
    let decideCalled = false;
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield assistant([
          {
            type: "tool_use",
            id: "tu_1",
            name: "Read",
            input: { conversation_id: "cid-1", to: "peer-x" },
          },
        ]);
        const decision = (await args.options.canUseTool!(
          "Read",
          { conversation_id: "cid-1", to: "peer-x" },
          {} as never,
        ))!;
        expect(decision.behavior).toBe("allow");
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });

    const host = new AgentHost(config, {
      onState: () => {},
      decidePermission: () => {
        decideCalled = true;
        return { allow: true };
      },
      interAgentAutoAllow: () => true,
      queryFn,
      now: () => "T",
    });
    await host.run();

    expect(decideCalled).toBe(true);
  });

  // ADR-0055 phase-33 Stage A: an oversized request_compact input must
  // never reach the operator's approval dialog at all — PermissionBroker
  // would drop the payload past its own serialized ceiling and the
  // operator could approve a call whose body they cannot read. Two
  // independent fixtures, because the guard runs validateRequestCompactInput
  // (raw cap, THEN serialized ceiling) as a whole: a raw-only check alone
  // would already deny fixture 1 while missing fixture 2 entirely, which a
  // single raw-only fixture cannot distinguish.
  const REQUEST_COMPACT_DENY_FIXTURES: {
    label: string;
    input: Record<string, unknown>;
  }[] = [
    {
      label: "raw resume_prompt 自体が cap を超える (whitespace-only)",
      input: { resume_prompt: " ".repeat(RESUME_PROMPT_MAX_BYTES + 1) },
    },
    {
      label:
        "raw は cap 内だが JSON escape 後の serialized ceiling を超える",
      input: { resume_prompt: "\\".repeat(RESUME_PROMPT_MAX_BYTES) },
    },
  ];
  for (const fixture of REQUEST_COMPACT_DENY_FIXTURES) {
    it(`request_compact の入力が deny 条件(${fixture.label})なら decidePermission を経由せず deny する`, async () => {
      let decideCalled = false;
      const states: string[] = [];
      const queryFn = makeQueryFn((args: QueryArgs) => {
        async function* gen(): AsyncGenerator<SDKMessage, void> {
          const decision = (await args.options.canUseTool!(
            REQUEST_COMPACT_TOOL_FQN,
            fixture.input,
            {} as never,
          ))!;
          expect(decision.behavior).toBe("deny");
          yield result("success", { result: "ok" });
        }
        return asQuery(gen());
      });

      const host = new AgentHost(config, {
        onState: (e) => states.push(e.state),
        decidePermission: () => {
          decideCalled = true;
          return { allow: true };
        },
        queryFn,
        now: () => "T",
      });
      await host.run();

      expect(decideCalled).toBe(false);
      // The gate denies before the broker dialog would even open — no
      // waiting_permission transition, not just no decidePermission call.
      expect(states).not.toContain("waiting_permission");
    });
  }

  it("cap 内の request_compact 入力は通常どおり decidePermission を経由する", async () => {
    let decideCalled = false;
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        const decision = (await args.options.canUseTool!(
          REQUEST_COMPACT_TOOL_FQN,
          { resume_prompt: "続きはここから" },
          {} as never,
        ))!;
        expect(decision.behavior).toBe("allow");
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });

    const host = new AgentHost(config, {
      onState: () => {},
      decidePermission: () => {
        decideCalled = true;
        return { allow: true };
      },
      queryFn,
      now: () => "T",
    });
    await host.run();

    expect(decideCalled).toBe(true);
  });
});

describe("AgentHost — question (AskUserQuestion, ADR-0027)", () => {
  const questions = [
    {
      question: "どれ?",
      header: "選択",
      multiSelect: false,
      options: [
        { label: "A", description: "a" },
        { label: "B", description: "b" },
      ],
    },
  ];

  it("decideQuestion が waiting_question→tool_running を駆動し answers を返す", async () => {
    const states: string[] = [];
    let updatedInput: Record<string, unknown> | undefined;
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield assistant([
          {
            type: "tool_use",
            id: "tu_1",
            name: "AskUserQuestion",
            input: { questions },
          },
        ]);
        const decision = (await args.options.canUseTool!(
          "AskUserQuestion",
          { questions },
          {} as never,
        ))!;
        if (decision.behavior === "allow") updatedInput = decision.updatedInput;
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });

    const host = new AgentHost(config, {
      onState: (e) => states.push(e.state),
      decideQuestion: () => ({ cancelled: false, answers: { "どれ?": "A" } }),
      queryFn,
      now: () => "T",
    });
    await host.run();

    const wqIdx = states.indexOf("waiting_question");
    expect(wqIdx).toBeGreaterThanOrEqual(0);
    expect(states[wqIdx + 1]).toBe("tool_running");
    expect(updatedInput).toMatchObject({
      questions,
      answers: { "どれ?": "A" },
    });
  });

  // The order of the SDK frames below is the one measured for issue #202: the
  // parent's note arrives as its own message before the question is asked.
  it("質問の前の途中経過は waiting_question より先に log に出る", async () => {
    const seen: string[] = [];
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield assistant([{ type: "thinking", thinking: "途中経過" }]);
        yield assistant([
          {
            type: "tool_use",
            id: "tu_1",
            name: "AskUserQuestion",
            input: { questions },
          },
        ]);
        await args.options.canUseTool!(
          "AskUserQuestion",
          { questions },
          {} as never,
        );
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });

    const host = new AgentHost(config, {
      onState: (e) => seen.push(e.state),
      onLog: (e) => {
        if (e.type === "log") seen.push(`${e.payload.kind}:${e.payload.text ?? ""}`);
      },
      decideQuestion: () => ({ cancelled: false, answers: { "どれ?": "A" } }),
      queryFn,
      now: () => "T",
    });
    await host.run();

    expect(
      seen.filter((item) => item === "waiting_question" || item.includes(":")),
    ).toEqual(["assistant:途中経過", "tool_use:", "waiting_question"]);
  });

  it("cancelled は deny を返す", async () => {
    let behavior = "";
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield assistant([
          {
            type: "tool_use",
            id: "tu_1",
            name: "AskUserQuestion",
            input: { questions },
          },
        ]);
        const decision = (await args.options.canUseTool!(
          "AskUserQuestion",
          { questions },
          {} as never,
        ))!;
        behavior = decision.behavior;
        yield result("success", { result: "x" });
      }
      return asQuery(gen());
    });

    const host = new AgentHost(config, {
      onState: () => {},
      decideQuestion: () => ({ cancelled: true }),
      queryFn,
      now: () => "T",
    });
    await host.run();
    expect(behavior).toBe("deny");
  });

  it("decideQuestion 未配線なら permission 経路に落ちて deny する", async () => {
    let behavior = "";
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield assistant([
          {
            type: "tool_use",
            id: "tu_1",
            name: "AskUserQuestion",
            input: { questions },
          },
        ]);
        const decision = (await args.options.canUseTool!(
          "AskUserQuestion",
          { questions },
          {} as never,
        ))!;
        behavior = decision.behavior;
        yield result("success", { result: "x" });
      }
      return asQuery(gen());
    });

    // No decideQuestion and no decidePermission: AskUserQuestion falls through
    // to the permission path, which fail-closed denies.
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    await host.run();
    expect(behavior).toBe("deny");
  });

  it("setPendingQuestion で waiting_question の ext に pending_question が乗る", async () => {
    const states: { state: string; ext: Record<string, unknown> }[] = [];
    const pendingRecord = { request_id: "q-x", questions, ts: "T" };

    let hostRef!: AgentHost;
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield assistant([
          {
            type: "tool_use",
            id: "tu_1",
            name: "AskUserQuestion",
            input: { questions },
          },
        ]);
        const decision = (await args.options.canUseTool!(
          "AskUserQuestion",
          { questions },
          {} as never,
        ))!;
        expect(decision.behavior).toBe("allow");
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });

    hostRef = new AgentHost(config, {
      onState: (e) => states.push({ state: e.state, ext: e.ext }),
      decideQuestion: () => {
        hostRef.setPendingQuestion(pendingRecord);
        queueMicrotask(() => hostRef.setPendingQuestion(null));
        return { cancelled: false, answers: { "どれ?": "A" } };
      },
      queryFn,
      now: () => "T",
    });

    await hostRef.run();

    const wq = states.find((s) => s.state === "waiting_question");
    expect(wq).toBeDefined();
    expect(wq!.ext).toMatchObject({ pending_question: pendingRecord });

    // The tool_running that follows the question must not carry it anymore.
    const wqIdx = states.findIndex((s) => s.state === "waiting_question");
    const trAfter = states
      .slice(wqIdx + 1)
      .find((s) => s.state === "tool_running");
    expect(trAfter).toBeDefined();
    expect(trAfter!.ext).not.toHaveProperty("pending_question");
  });
});

describe("AgentHost — input queue/notify/close", () => {
  it("send でキューに積み close でセッションが終わる", async () => {
    const received: string[] = [];
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        for await (const m of args.prompt) {
          const content = m.message.content;
          received.push(typeof content === "string" ? content : "");
          yield result("success", { result: "drained" });
        }
      }
      return asQuery(gen());
    });

    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    const done = host.run();
    host.send("a");
    host.send("b");
    host.close();
    await done;
    expect(received).toEqual(["a", "b"]);
  });

  it("send は rest 状態で sending を発行する (#32)", async () => {
    const states: string[] = [];
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        for await (const _ of args.prompt) void _;
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, {
      onState: (e) => states.push(e.state),
      queryFn,
      now: () => "T",
    });
    const done = host.run();
    host.send("hello");
    host.close();
    await done;
    expect(states).toContain("sending");
  });

  it("close 後の send は投げる", async () => {
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn: scriptedQuery([]),
      now: () => "T",
    });
    host.close();
    await expect(host.send("x")).rejects.toThrow(/closed/);
  });

  it("interrupt は query.interrupt へ委譲する", async () => {
    const interrupt = vi.fn(async () => {});
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        // Stay open until the input stream closes.
        for await (const _ of args.prompt) void _;
      }
      return asQuery(gen(), interrupt);
    });

    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    const done = host.run();
    await host.interrupt();
    expect(interrupt).toHaveBeenCalledOnce();
    host.close();
    await done;
  });

  it("interrupt は run 前は no-op (#51)", async () => {
    // protocol.md A6: a stale/early interrupt is left to the wrapper to
    // absorb. Before run(), #query is null and interrupt() must resolve
    // without throwing — the optional-chain on #query?.interrupt() is the
    // wrapper-side no-op contract the server relays into.
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn: scriptedQuery([]),
      now: () => "T",
    });
    await expect(host.interrupt()).resolves.toBeUndefined();
  });

  it("interrupt の連打はそのつど SDK へ伝播する (#51)", async () => {
    // B3: idempotency is delegated to the SDK; the wrapper relays each call
    // verbatim, so two operator clicks reach Query.interrupt() twice.
    const interrupt = vi.fn(async () => {});
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        for await (const _ of args.prompt) void _;
      }
      return asQuery(gen(), interrupt);
    });
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    const done = host.run();
    await host.interrupt();
    await host.interrupt();
    expect(interrupt).toHaveBeenCalledTimes(2);
    host.close();
    await done;
  });
});

describe("AgentHost — model/effort 切替 (#54)", () => {
  const richEffortConfig: WrapperConfig = {
    ...config,
    claude_engine_catalog: [
      {
        value: "default",
        display_name: "Default",
        effort_levels: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        value: "sonnet",
        display_name: "Sonnet",
        effort_levels: ["low", "medium", "high", "xhigh", "max"],
      },
    ],
  };
  const modelInfos = [
    {
      value: "default",
      displayName: "Default (recommended)",
      description: "d",
      supportsEffort: true,
      supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    },
    // Haiku has no effort support: effort_levels must be omitted.
    { value: "haiku", displayName: "Haiku", description: "h" },
  ];

  const probeRows = (model: string) => [
    { value: "default", display_name: "Default", description: "", effort_levels: ["low"] },
    { value: model, display_name: model, description: "", effort_levels: ["low", "high"] },
  ];

  it("a late startup probe cannot replace a successful manual pre-Query refresh", async () => {
    const startupStarted = deferred<void>();
    const releaseStartup = deferred<void>();
    const startupRows = probeRows("startup");
    const manualRows = probeRows("manual");
    const host = new AgentHost(config, {
      onState: () => {},
      probeFn: async (deps) => {
        if (deps?.includeUsage) {
          startupStarted.resolve();
          await releaseStartup.promise;
          return { ok: true, models: startupRows, elapsed_ms: 1 };
        }
        return { ok: true, models: manualRows, elapsed_ms: 1 };
      },
    });

    const startup = host.probeRateLimits();
    await startupStarted.promise;
    await expect(host.refreshCatalogFor()).resolves.toMatchObject({ ok: true });
    expect((host.statusExtSnapshot().models as { value: string }[]).map((model) => model.value)).toContain("manual");
    releaseStartup.resolve();
    await startup;
    expect((host.statusExtSnapshot().models as { value: string }[]).map((model) => model.value)).toContain("manual");
    expect((host.statusExtSnapshot().models as { value: string }[]).map((model) => model.value)).not.toContain("startup");
  });

  it("a failed manual pre-Query refresh does not suppress the startup probe", async () => {
    const startupRows = probeRows("startup");
    const host = new AgentHost(config, {
      onState: () => {},
      probeFn: async (deps) => deps?.includeUsage
        ? { ok: true, models: startupRows, elapsed_ms: 1 }
        : { ok: false, reason: "auth_failed", elapsed_ms: 1 },
    });

    await expect(host.refreshCatalogFor()).resolves.toMatchObject({ ok: false });
    await host.probeRateLimits();
    expect((host.statusExtSnapshot().models as { value: string }[]).map((model) => model.value)).toContain("startup");
  });

  it("a live catalog that changes rows under the same model is announced without a transition (issue #448)", async () => {
    const envs: Envelope[] = [];
    const releaseQuery = deferred<void>();
    const host = new AgentHost(
      { ...config, claude_engine_catalog: sonnetCatalogRows(["low", "high"]) },
      {
        onState: (event) => envs.push(event),
        modelSource: "config",
        queryOptions: { model: "sonnet" },
        queryFn: makeQueryFn(() =>
          asQuery(
            (async function* () {
              yield msg({ type: "system", subtype: "init", model: "sonnet" });
              await releaseQuery.promise;
            })(),
            async () => {},
            undefined,
            { supportedModels: async () => sonnetModelInfos(["low"]) },
          ),
        ),
      },
    );
    const running = host.run();
    await vi.waitFor(() =>
      expect(envs.at(-1)?.ext.models).toEqual(sonnetCatalogRows(["low"])),
    );
    // Only the catalog changed: the model index and the state stayed put.
    expect(new Set(envs.map((event) => event.ext.model))).toEqual(new Set(["sonnet"]));
    expect(new Set(envs.map((event) => event.state)).size).toBe(1);
    releaseQuery.resolve();
    await running;
  });

  it("a live catalog identical to the current one is not re-announced (issue #448)", async () => {
    const envs: Envelope[] = [];
    const releaseQuery = deferred<void>();
    const fetched = deferred<void>();
    const host = new AgentHost(
      { ...config, claude_engine_catalog: sonnetCatalogRows(["low"]) },
      {
        onState: (event) => envs.push(event),
        modelSource: "config",
        queryOptions: { model: "sonnet" },
        queryFn: makeQueryFn(() =>
          asQuery(
            (async function* () {
              yield msg({ type: "system", subtype: "init", model: "sonnet" });
              await releaseQuery.promise;
            })(),
            async () => {},
            undefined,
            {
              supportedModels: async () => {
                fetched.resolve();
                return sonnetModelInfos(["low"]);
              },
            },
          ),
        ),
      },
    );
    const running = host.run();
    await fetched.promise;
    await new Promise((resolve) => setImmediate(resolve));
    expect(host.statusExtSnapshot().models).toEqual(sonnetCatalogRows(["low"]));
    // The init transition's own envelope is the only one.
    expect(envs).toHaveLength(1);
    releaseQuery.resolve();
    await running;
  });

  it("a live Query catalog replaces manual and late startup catalogs", async () => {
    const startupStarted = deferred<void>();
    const releaseStartup = deferred<void>();
    const liveCatalogStarted = deferred<void>();
    const releaseQuery = deferred<void>();
    const startupRows = probeRows("startup");
    const manualRows = probeRows("manual");
    const liveRows: ModelInfo[] = [
      {
        value: "default",
        displayName: "Default",
        description: "",
        supportedEffortLevels: ["low"],
      } as ModelInfo,
      {
        value: "live",
        displayName: "Live",
        description: "",
        supportedEffortLevels: ["low", "high"],
      } as ModelInfo,
    ];
    const envs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: (event) => envs.push(event),
      probeFn: async (deps) => {
        if (deps?.includeUsage) {
          startupStarted.resolve();
          await releaseStartup.promise;
          return { ok: true, models: startupRows, elapsed_ms: 1 };
        }
        return { ok: true, models: manualRows, elapsed_ms: 1 };
      },
      queryFn: makeQueryFn(() =>
        asQuery(
          (async function* () {
            yield msg({ type: "system", subtype: "init", model: "default" });
            await releaseQuery.promise;
          })(),
          async () => {},
          undefined,
          {
            supportedModels: async () => {
              liveCatalogStarted.resolve();
              return liveRows;
            },
          },
        ),
      ),
    });

    const startup = host.probeRateLimits();
    await startupStarted.promise;
    await host.refreshCatalogFor();
    const running = host.run();
    await liveCatalogStarted.promise;
    await vi.waitFor(() =>
      expect((host.statusExtSnapshot().models as { value: string }[]).map((model) => model.value)).toContain("live"),
    );
    await vi.waitFor(() =>
      expect((envs.at(-1)?.ext.models as { value: string }[]).map((model) => model.value)).toContain("live"),
    );
    releaseStartup.resolve();
    await startup;
    expect((host.statusExtSnapshot().models as { value: string }[]).map((model) => model.value)).toContain("live");
    expect((host.statusExtSnapshot().models as { value: string }[]).map((model) => model.value)).not.toContain("manual");
    expect((envs.at(-1)?.ext.models as { value: string }[]).map((model) => model.value)).not.toContain("manual");
    releaseQuery.resolve();
    await running;
  });

  it("a live Query catalog outranks a startup probe that completes afterward", async () => {
    const startupStarted = deferred<void>();
    const releaseStartup = deferred<void>();
    const liveCatalogStarted = deferred<void>();
    const releaseQuery = deferred<void>();
    const startupRows = probeRows("startup");
    const liveRows: ModelInfo[] = [
      {
        value: "default",
        displayName: "Default",
        description: "",
        supportedEffortLevels: ["low"],
      } as ModelInfo,
      {
        value: "live",
        displayName: "Live",
        description: "",
        supportedEffortLevels: ["low", "high"],
      } as ModelInfo,
    ];
    const envs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: (event) => envs.push(event),
      probeFn: async (deps) => {
        startupStarted.resolve();
        await releaseStartup.promise;
        return deps?.includeUsage
          ? { ok: true, models: startupRows, elapsed_ms: 1 }
          : { ok: false, reason: "auth_failed", elapsed_ms: 1 };
      },
      queryFn: makeQueryFn(() =>
        asQuery(
          (async function* () {
            yield msg({ type: "system", subtype: "init", model: "default" });
            await releaseQuery.promise;
          })(),
          async () => {},
          undefined,
          {
            supportedModels: async () => {
              liveCatalogStarted.resolve();
              return liveRows;
            },
          },
        ),
      ),
    });

    const startup = host.probeRateLimits();
    await startupStarted.promise;
    const running = host.run();
    await liveCatalogStarted.promise;
    await vi.waitFor(() =>
      expect((host.statusExtSnapshot().models as { value: string }[]).map((model) => model.value)).toContain("live"),
    );
    await vi.waitFor(() =>
      expect((envs.at(-1)?.ext.models as { value: string }[]).map((model) => model.value)).toContain("live"),
    );
    releaseStartup.resolve();
    await startup;
    expect((host.statusExtSnapshot().models as { value: string }[]).map((model) => model.value)).toContain("live");
    expect((host.statusExtSnapshot().models as { value: string }[]).map((model) => model.value)).not.toContain("startup");
    expect((envs.at(-1)?.ext.models as { value: string }[]).map((model) => model.value)).not.toContain("startup");
    releaseQuery.resolve();
    await running;
  });

  it("an empty live supportedModels result does not outrank the startup catalog", async () => {
    const startupStarted = deferred<void>();
    const releaseStartup = deferred<void>();
    const liveFetchAttempted = deferred<void>();
    const releaseQuery = deferred<void>();
    const startupRows = probeRows("startup");
    const host = new AgentHost(config, {
      onState: () => {},
      probeFn: async (deps) => {
        startupStarted.resolve();
        await releaseStartup.promise;
        return deps?.includeUsage
          ? { ok: true, models: startupRows, elapsed_ms: 1 }
          : { ok: false, reason: "auth_failed", elapsed_ms: 1 };
      },
      queryFn: makeQueryFn(() =>
        asQuery(
          (async function* () {
            yield msg({ type: "system", subtype: "init", model: "default" });
            await releaseQuery.promise;
          })(),
          async () => {},
          undefined,
          {
            supportedModels: async () => {
              liveFetchAttempted.resolve();
              return [];
            },
          },
        ),
      ),
    });

    const startup = host.probeRateLimits();
    await startupStarted.promise;
    const running = host.run();
    await liveFetchAttempted.promise;
    releaseStartup.resolve();
    await startup;
    expect((host.statusExtSnapshot().models as { value: string }[]).map((model) => model.value)).toContain("startup");
    releaseQuery.resolve();
    await running;
  });

  it("run 前の model/effort choice を first Query Options へ保持する (#107)", async () => {
    const envs: Envelope[] = [];
    let seenOptions: Options | undefined;
    const host = new AgentHost(richEffortConfig, {
      onState: (e) => envs.push(e),
      queryFn: makeQueryFn((args) => {
        seenOptions = args.options;
        async function* gen(): AsyncGenerator<SDKMessage, void> {}
        return asQuery(gen());
      }),
      now: () => "T",
    });

    await host.setModel("default");
    await host.setEffort("max");
    await host.run();

    expect(seenOptions).toMatchObject({
      model: "default",
      effort: "max",
    });
    expect(host.statusExtSnapshot()).toMatchObject({
      model: "default",
      model_source: "config",
      effort: "max",
      effort_source: "config",
      effective: {
        model: "default",
        effort: "max",
      },
    });
    expect(envs.at(-1)?.ext).toMatchObject({
      model: "default",
      effort: "max",
    });
  });

  it("idle run 後の first-turn 前 choice も Query生成まで buffer する (#107)", async () => {
    let seenOptions: Options | undefined;
    let queryCreated = false;
    const host = new AgentHost(richEffortConfig, {
      onState: () => {},
      deferQueryUntilFirstInput: true,
      queryFn: makeQueryFn((args) => {
        queryCreated = true;
        seenOptions = args.options;
        async function* gen(): AsyncGenerator<SDKMessage, void> {}
        return asQuery(gen());
      }),
      now: () => "T",
    });

    const done = host.run();
    await Promise.resolve();
    expect(queryCreated).toBe(false);
    await host.setModel("default");
    await host.setEffort("max");
    await host.send("first turn");
    await done;

    expect(queryCreated).toBe(true);
    expect(seenOptions).toMatchObject({
      model: "default",
      effort: "max",
    });
  });

  it("idle Query待機は first turn 前の close で終了する (#107)", async () => {
    const queryFn = vi.fn(scriptedQuery([]));
    const host = new AgentHost(config, {
      onState: () => {},
      deferQueryUntilFirstInput: true,
      queryFn,
      now: () => "T",
    });
    const done = host.run();
    await Promise.resolve();
    host.close();
    await done;
    expect(queryFn).not.toHaveBeenCalled();
  });

  it("run 前は account default の effort を model choice より先に選べる (#107)", async () => {
    let seenOptions: Options | undefined;
    const host = new AgentHost(richEffortConfig, {
      onState: () => {},
      queryFn: makeQueryFn((args) => {
        seenOptions = args.options;
        async function* gen(): AsyncGenerator<SDKMessage, void> {}
        return asQuery(gen());
      }),
      now: () => "T",
    });
    await host.setEffort("high");
    await host.run();
    expect(seenOptions?.model).toBeUndefined();
    expect(seenOptions?.effort).toBe("high");
  });

  it("supportedModels を ext.models に付与する", async () => {
    const envs: Envelope[] = [];
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: "claude-x" });
        yield assistant([{ type: "text", text: "hi" }]);
        yield result("success", { result: "ok" });
        // A later state_change, by which point the fire-and-forget
        // supportedModels fetch (triggered on init) has resolved.
        yield assistant([{ type: "text", text: "more" }]);
      }
      return asQuery(gen(), async () => {}, undefined, {
        supportedModels: async () => modelInfos,
      });
    });
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn,
      now: () => "T",
    });
    await host.run();
    const withModels = envs.filter((e) => e.state === "thinking").at(-1);
    expect(withModels?.ext?.models).toEqual([
      {
        value: "default",
        display_name: "Default (recommended)",
        description: "d",
        effort_levels: ["low", "medium", "high", "xhigh", "max"],
      },
      { value: "haiku", display_name: "Haiku", description: "h" },
    ]);
  });

  it("明示 startup effort/source を ext と SDK Options に反映する (#105)", async () => {
    const envs: Envelope[] = [];
    let seenOptions: Options | undefined;
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      effortSource: "config",
      queryOptions: { effort: "high" },
      queryFn: (args) => {
        seenOptions = args.options;
        async function* gen(): AsyncGenerator<SDKMessage, void> {
          yield assistant([{ type: "text", text: "hi" }]);
        }
        return asQuery(gen());
      },
      now: () => "T",
    });
    await host.run();
    expect(seenOptions?.effort).toBe("high");
    expect(envs[0]?.ext).toMatchObject({
      effort: "high",
      effort_source: "config",
      effective: { effort: "high", effort_source: "config" },
    });
  });

  it("setModel は query.setModel へエイリアスを委譲する", async () => {
    const setModel = vi.fn(async () => {});
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        for await (const _ of args.prompt) void _;
      }
      return asQuery(gen(), async () => {}, undefined, { setModel });
    });
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    const done = host.run();
    await host.setModel("opus[1m]");
    expect(setModel).toHaveBeenCalledWith("opus[1m]");
    host.close();
    await done;
  });

  it("live canonical setModel はcanonical入力をSDKと#modelへそのまま渡す", async () => {
    const setModel = vi.fn(async () => {});
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        for await (const _ of args.prompt) void _;
      }
      return asQuery(gen(), async () => {}, undefined, { setModel });
    });
    const host = new AgentHost(
      {
        ...config,
        claude_engine_catalog: [
          {
            value: "default",
            display_name: "Default",
            resolved_model: "claude-opus-5",
          },
          {
            value: "opus",
            display_name: "Opus",
            resolved_model: "claude-opus-5",
          },
        ],
      },
      { onState: () => {}, queryFn, now: () => "T" },
    );

    const done = host.run();
    await host.setModel("claude-opus-5");
    // Both rows resolve to this canonical ID; metadata uses their shared
    // effort intersection, but must never normalize the SDK argument.
    expect(setModel).toHaveBeenCalledWith("claude-opus-5");
    expect(host.statusSnapshot()).toMatchObject({ model: "claude-opus-5" });
    host.close();
    await done;
  });

  it("run前 setModel(canonical) はfirst Query Optionsへそのまま保持する", async () => {
    let seenOptions: Options | undefined;
    const queryFn = makeQueryFn((args: QueryArgs) => {
      seenOptions = args.options;
      async function* gen(): AsyncGenerator<SDKMessage, void> {}
      return asQuery(gen());
    });
    const host = new AgentHost(
      {
        ...config,
        claude_engine_catalog: [
          {
            value: "sonnet",
            display_name: "Sonnet",
            resolved_model: "claude-sonnet-5",
          },
        ],
      },
      {
        onState: () => {},
        queryFn,
        now: () => "T",
      },
    );

    // This pins the wrapper's pre-init transfer contract. It is not evidence
    // that the SDK accepts canonical input; that acceptance comes from the
    // separate runtime observation documented in docs/reference/engines/claude-events.md.
    await host.setModel("claude-sonnet-5");
    expect(host.statusSnapshot()).toMatchObject({ model: "claude-sonnet-5" });
    await host.run();
    expect(seenOptions?.model).toBe("claude-sonnet-5");
  });

  it("persisted canonical model はalias catalog rowに解決され、default rollbackしない", async () => {
    const host = new AgentHost(config, {
      onState: () => {},
      modelSource: "config",
      queryOptions: { model: "claude-sonnet-5" },
      probeFn: async () => ({
        ok: true,
        models: [
          {
            value: "sonnet",
            display_name: "Sonnet",
            description: "",
            resolved_model: "claude-sonnet-5",
          },
          {
            value: "opus[1m]",
            display_name: "Opus 1M",
            description: "",
            resolved_model: "claude-sonnet-5",
          },
        ],
        elapsed_ms: 1,
      }),
      now: () => "T",
    });

    await expect(host.refreshCatalogFor()).resolves.toEqual({
      ok: true,
      models_count: 2,
    });
    expect(host.statusSnapshot()).toMatchObject({
      model: "claude-sonnet-5",
      model_source: "config",
    });
    expect(host.statusExtSnapshot()).not.toHaveProperty("switch_error");
  });

  it("canonical active model はalias catalog rowから effort capability を得る", () => {
    const host = new AgentHost(
      {
        ...config,
        claude_engine_catalog: [
          {
            value: "sonnet",
            display_name: "Sonnet",
            effort_levels: ["low", "medium", "high"],
            resolved_model: "claude-sonnet-5",
          },
        ],
      },
      {
        onState: () => {},
        modelSource: "config",
        queryOptions: { model: "claude-sonnet-5" },
      },
    );

    expect(host.statusExtSnapshot().session_capabilities).toMatchObject({
      supports_effort_switch: true,
    });
  });

  it("init が同一 model の別綴り (alias) を報告しても canonical の explicit pick はそのまま (issue #363)", async () => {
    // Pre-#363 the init report overwrote #model, so the alias won the
    // catalog lookup. The pick is now the operator's (the resume snapshot
    // re-sends it), so the lookup stays keyed on the canonical pick and the
    // alias report is neither adopted nor shown as a fallback.
    const envs: Envelope[] = [];
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: "sonnet" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(
      {
        ...config,
        claude_engine_catalog: [
          {
            value: "default",
            display_name: "Default",
            resolved_model: "claude-sonnet-5",
          },
          {
            value: "sonnet",
            display_name: "Sonnet",
            effort_levels: ["low", "medium", "high"],
            resolved_model: "claude-sonnet-5",
          },
        ],
      },
      {
        onState: (env) => envs.push(env),
        queryFn,
        modelSource: "config",
        queryOptions: { model: "claude-sonnet-5" },
        now: () => "T",
      },
    );

    await host.run();
    expect(host.statusSnapshot()).toMatchObject({
      model: "claude-sonnet-5",
      model_source: "config",
    });
    const ext = host.statusExtSnapshot();
    expect(ext).toMatchObject({
      model: "claude-sonnet-5",
      model_source: "config",
      effective: { model: "claude-sonnet-5", model_source: "config" },
    });
    // The canonical pick matches both rows; default lacks effort, and the
    // canonical intersection fails closed (ADR-0037 追補) — the alias report
    // no longer narrows the lookup to the value-exact sonnet row.
    expect(ext.session_capabilities).toMatchObject({
      supports_effort_switch: false,
    });
    expect(ext.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: "sonnet",
          resolved_model: "claude-sonnet-5",
        }),
      ]),
    );
    expect(envs.some((env) => env.ext.model === "sonnet")).toBe(false);
    expect(envs.some((env) => env.ext.model_source === "fallback")).toBe(false);
  });

  it("canonical lookup rowのeffort_levelsでinvalid effortを判定する", async () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(
      {
        ...config,
        claude_engine_catalog: [
          {
            value: "sonnet",
            display_name: "Sonnet",
            effort_levels: ["low"],
            resolved_model: "claude-sonnet-5",
          },
        ],
      },
      {
        onState: (env) => envs.push(env),
        effortSource: "config",
        queryOptions: { effort: "high" },
      },
    );

    await host.setModel("claude-sonnet-5");
    expect(host.statusSnapshot()).toMatchObject({ model: "claude-sonnet-5" });
    expect(host.statusSnapshot()).not.toHaveProperty("effort");
    expect(envs.at(-1)?.ext).toMatchObject({ effort_reset: true });
  });

  it("canonical multi-match setModel は非共通のpre-init effortをresetし入力を保持する", async () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(
      {
        ...config,
        claude_engine_catalog: [
          {
            value: "default",
            display_name: "Default",
            effort_levels: ["low", "high"],
            resolved_model: "claude-shared-5",
          },
          {
            value: "opus[1m]",
            display_name: "Opus 1M",
            effort_levels: ["medium", "high"],
            resolved_model: "claude-shared-5",
          },
        ],
      },
      {
        onState: (env) => envs.push(env),
        modelSource: "config",
        effortSource: "config",
        queryOptions: { model: "default", effort: "low" },
      },
    );

    await host.setModel("claude-shared-5");

    // Canonical fallback uses the shared ["high"] domain, so retained low
    // is invalid. The chosen canonical input itself is never normalized.
    expect(host.statusSnapshot()).toMatchObject({ model: "claude-shared-5" });
    expect(host.statusSnapshot()).not.toHaveProperty("effort");
    expect(envs.at(-1)?.ext).toMatchObject({ effort_reset: true });
  });

  it("value exact match wins before a shared resolved_model match", async () => {
    const host = new AgentHost(
      {
        ...config,
        claude_engine_catalog: [
          {
            value: "default",
            display_name: "Default",
            effort_levels: ["low"],
            resolved_model: "claude-opus-5",
          },
          {
            value: "opus",
            display_name: "Opus",
            effort_levels: ["high"],
            resolved_model: "claude-opus-5",
          },
        ],
      },
      {
        onState: () => {},
        modelSource: "config",
        effortSource: "config",
        queryOptions: { model: "default", effort: "high" },
      },
    );

    await host.setModel("opus");
    // If canonical matching ran in the same pass as value matching, the
    // preceding default row would win and clear the retained high effort.
    expect(host.statusSnapshot()).toMatchObject({
      model: "opus",
      effort: "high",
    });
  });

  it("canonical multi-match with a shared effort domain keeps switching enabled", async () => {
    const host = new AgentHost(
      {
        ...config,
        claude_engine_catalog: [
          {
            value: "default",
            display_name: "Default",
            effort_levels: ["low", "high"],
            resolved_model: "claude-shared-5",
          },
          {
            value: "opus[1m]",
            display_name: "Opus 1M",
            effort_levels: ["low", "high"],
            resolved_model: "claude-shared-5",
          },
        ],
      },
      {
        onState: () => {},
        modelSource: "config",
        queryOptions: { model: "claude-shared-5" },
      },
    );

    expect(host.statusExtSnapshot().session_capabilities).toMatchObject({
      supports_effort_switch: true,
    });
    await expect(host.setEffort("high")).resolves.toBeUndefined();
    expect(host.statusSnapshot()).toMatchObject({ effort: "high" });
  });

  it("canonical multi-match intersects effort and missing levels fail closed", async () => {
    const intersecting = new AgentHost(
      {
        ...config,
        claude_engine_catalog: [
          {
            value: "default",
            display_name: "Default",
            effort_levels: ["low", "high"],
            resolved_model: "claude-shared-5",
          },
          {
            value: "opus[1m]",
            display_name: "Opus 1M",
            effort_levels: ["medium", "high"],
            resolved_model: "claude-shared-5",
          },
        ],
      },
      {
        onState: () => {},
        modelSource: "config",
        queryOptions: { model: "claude-shared-5" },
      },
    );

    await expect(intersecting.setEffort("low")).rejects.toThrow(
      "effort_level_unsupported",
    );
    await expect(intersecting.setEffort("high")).resolves.toBeUndefined();

    const missingLevels = new AgentHost(
      {
        ...config,
        claude_engine_catalog: [
          {
            value: "default",
            display_name: "Default",
            effort_levels: ["high"],
            resolved_model: "claude-shared-5",
          },
          {
            value: "opus[1m]",
            display_name: "Opus 1M",
            resolved_model: "claude-shared-5",
          },
        ],
      },
      {
        onState: () => {},
        modelSource: "config",
        queryOptions: { model: "claude-shared-5" },
      },
    );

    expect(
      missingLevels.statusExtSnapshot().session_capabilities,
    ).toMatchObject({
      supports_effort_switch: false,
    });
    await expect(missingLevels.setEffort("high")).rejects.toThrow(
      "effort_level_unsupported",
    );
  });

  it("empty resolved_model is not a canonical catalog join key", async () => {
    const host = new AgentHost(
      {
        ...config,
        claude_engine_catalog: [
          {
            value: "sonnet",
            display_name: "Sonnet",
            effort_levels: ["high"],
            resolved_model: "",
          },
        ],
      },
      {
        onState: () => {},
        modelSource: "config",
        queryOptions: { model: "" },
      },
    );

    await expect(host.setEffort("high")).rejects.toThrow(
      "effort_catalog_unavailable",
    );
  });

  it("setModel 成功で context 世代が進み古い refresh 結果が捨てられる (ADR-0040 must-fix C)", async () => {
    // model 切替中に旧 model の refresh が in-flight → 新 trigger は
    // inflight guard で drop、finally の re-kick で新 generation の refresh が
    // 動く。旧 usage は generation guard で捨てられる。
    const envs: Envelope[] = [];
    const firstRefreshStarted = deferred<void>();
    const freshPublished = deferred<void>();
    let releaseFirst!: (value: unknown) => void;
    const firstGate = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    // 1 回目 (init 由来): pending Promise で保持し、setModel 完了後まで解決させない
    // 2 回目以降 (post-switch): 即座に新 usage を返す
    let call = 0;
    const staleUsage = {
      totalTokens: 10000,
      maxTokens: 200000,
      percentage: 5,
      model: "default",
    };
    const freshUsage = {
      totalTokens: 500,
      maxTokens: 1000000,
      percentage: 0,
      model: "opus[1m]",
    };
    const getContextUsage = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        firstRefreshStarted.resolve();
        await firstGate;
        return staleUsage;
      }
      return freshUsage;
    });
    const setModel = vi.fn(async () => {});
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: "default" });
        for await (const _ of args.prompt) void _;
      }
      return asQuery(gen(), async () => {}, getContextUsage, {
        setModel,
        supportedModels: async () => modelInfos,
      });
    });
    const host = new AgentHost(config, {
      onState: (e) => {
        envs.push(e);
        if (
          (e.ext as { context?: { used_tokens?: number } }).context
            ?.used_tokens === 500
        ) {
          freshPublished.resolve();
        }
      },
      queryFn,
      now: () => "T",
    });
    const done = host.run();
    await firstRefreshStarted.promise;
    await host.setModel("default");
    // 旧 refresh を release。generation guard により結果は破棄される。
    releaseFirst(undefined);
    await freshPublished.promise;
    // 最後の envelope に載る context は fresh (staleUsage ではなく freshUsage)
    const lastCtx = envs
      .filter((e) => (e.ext as { context?: unknown }).context !== undefined)
      .at(-1);
    expect(lastCtx?.ext.context).toMatchObject({
      used_tokens: 500,
      max_tokens: 1000000,
    });
    expect(lastCtx?.ext.context_budget).toMatchObject({
      work_budget_tokens: 600000,
    });
    host.close();
    await done;
  });

  it("SDK が maxTokens=0 を返しても context_budget の分母を 1 token に保つ (#254)", async () => {
    const envs: Envelope[] = [];
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield assistant([{ type: "text", text: "hi" }]);
        yield result("success", { result: "ok" });
        yield assistant([{ type: "text", text: "more" }]);
      }
      return asQuery(
        gen(),
        async () => {},
        async () => ({ totalTokens: 0, maxTokens: 0, percentage: 0 }),
      );
    });
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn,
      now: () => "T",
    });
    await host.run();
    expect(
      envs.filter((e) => e.state === "thinking").at(-1)?.ext,
    ).toMatchObject({
      context: { used_tokens: 0, max_tokens: 0, used_percentage: 0 },
      context_budget: {
        work_budget_tokens: 1,
        work_budget_percentage: 0,
      },
    });
  });

  it("setModel 成功後の effort reset 失敗でも旧 context は残らない (藤 review turn-5 R1)", async () => {
    // R1 must-fix: setModel resolve 直後・applyFlagSettings reject 時に、
    // 旧 model の #context が authoritative に残る不整合を防ぐ。
    // model apply 成功を境に generation bump + #context=null を実行し、
    // catch path でも新 model 用 refresh を kick する。
    const envs: Envelope[] = [];
    const stalePublished = deferred<void>();
    const freshPublished = deferred<void>();
    const staleContextUsage = {
      totalTokens: 8000,
      maxTokens: 200000,
      percentage: 4,
      model: "default",
    };
    const freshContextUsage = {
      totalTokens: 100,
      maxTokens: 1000000,
      percentage: 0,
      model: "haiku",
    };
    // 1 回目 (init retry で最初の refresh): 旧 model 用の値。以降は新 model 用。
    let call = 0;
    const getContextUsage = vi.fn(async () => {
      call += 1;
      return call === 1 ? staleContextUsage : freshContextUsage;
    });
    const setModel = vi.fn(async () => {});
    // applyFlagSettings は必ず reject
    const applyFlagSettings = vi.fn(async () => {
      throw new Error("effort reset rejected");
    });
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: "default" });
        for await (const _ of args.prompt) void _;
      }
      return asQuery(gen(), async () => {}, getContextUsage, {
        setModel,
        applyFlagSettings,
        supportedModels: async () => modelInfos,
      });
    });
    const host = new AgentHost(config, {
      onState: (e) => {
        envs.push(e);
        const used = (e.ext as { context?: { used_tokens?: number } }).context
          ?.used_tokens;
        if (used === 8000) stalePublished.resolve();
        if (used === 100) freshPublished.resolve();
      },
      queryFn,
      now: () => "T",
      effortSource: "config",
      queryOptions: { effort: "high" },
    });
    const done = host.run();
    await stalePublished.promise;
    const beforeSwitch = envs.at(-1);
    expect(beforeSwitch?.ext.context).toMatchObject({
      used_tokens: 8000,
      max_tokens: 200000,
    });
    // haiku (無 effort) へ切替 → applyFlagSettings reject で throw
    await expect(host.setModel("haiku")).rejects.toThrow(
      "effort reset rejected",
    );
    // 直後 (switch_error を運ぶ envelope): 旧 context が「絶対に」乗っていない
    const switchErrEnv = envs
      .filter((e) => e.ext.switch_error !== undefined)
      .at(-1);
    expect(switchErrEnv?.ext.context).toBeUndefined();
    expect(switchErrEnv?.ext.model).toBe("haiku");
    await freshPublished.promise;
    // 以降の envelope に fresh context (新 model 用) が乗っている
    const lastCtx = envs
      .filter((e) => (e.ext as { context?: unknown }).context !== undefined)
      .at(-1);
    expect(lastCtx?.ext.context).toMatchObject({
      used_tokens: 100,
      max_tokens: 1000000,
    });
    host.close();
    await done;
  });

  it("setEffort は pending を出して control ack で即時 commit する (max 含む)", async () => {
    const envs: Envelope[] = [];
    const applyFlagSettings = vi.fn(async () => {});
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        for await (const _ of args.prompt) void _;
      }
      return asQuery(gen(), async () => {}, undefined, { applyFlagSettings });
    });
    const host = new AgentHost(richEffortConfig, {
      onState: (e) => envs.push(e),
      queryFn,
      now: () => "T",
    });
    const done = host.run();
    await host.setEffort("max");
    expect(applyFlagSettings).toHaveBeenCalledWith({ effortLevel: "max" });
    expect(envs.at(-2)?.ext.pending_effort).toBe("max");
    expect(envs.at(-1)?.ext).toMatchObject({
      effort: "max",
      effort_source: "config",
      effective: { effort: "max", effort_source: "config" },
    });
    expect(envs.at(-1)?.ext.pending_effort).toBeUndefined();
    host.close();
    await done;
  });

  it("setEffort reject は last-good へ rollback して loud failure を出す", async () => {
    const envs: Envelope[] = [];
    const applyFlagSettings = vi.fn(async () => {
      throw new Error("rejected");
    });
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        for await (const _ of args.prompt) void _;
      }
      return asQuery(gen(), async () => {}, undefined, { applyFlagSettings });
    });
    const host = new AgentHost(richEffortConfig, {
      onState: (e) => envs.push(e),
      queryFn,
      now: () => "T",
      effortSource: "config",
      queryOptions: { effort: "low" },
    });
    const done = host.run();
    await expect(host.setEffort("high")).rejects.toThrow("rejected");
    expect(envs.at(-1)?.ext).toMatchObject({
      effort: "low",
      effort_source: "config",
      switch_error: {
        kind: "effort",
        requested: "high",
        reason: "control_rejected",
        rolled_back_to: "low",
      },
    });
    host.close();
    await done;
  });

  it("a live catalog level miss is rejected locally before the SDK control call", async () => {
    const envs: Envelope[] = [];
    const releaseQuery = deferred<void>();
    const applyFlagSettings = vi.fn(async () => {});
    const queryFn = makeQueryFn(() =>
      asQuery(
        (async function* () {
          yield msg({ type: "system", subtype: "init", model: "sonnet" });
          await releaseQuery.promise;
        })(),
        async () => {},
        undefined,
        {
          applyFlagSettings,
          supportedModels: async () => [
            {
              value: "default",
              displayName: "Default",
              description: "",
              supportedEffortLevels: ["low"],
            } as ModelInfo,
            {
              value: "sonnet",
              displayName: "Sonnet",
              description: "",
              supportedEffortLevels: ["low"],
            } as ModelInfo,
          ],
        },
      ),
    );
    const host = new AgentHost(config, {
      onState: (event) => envs.push(event),
      queryFn,
      modelSource: "config",
      queryOptions: { model: "sonnet" },
    });
    const running = host.run();
    await vi.waitFor(() =>
      expect((host.statusExtSnapshot().models as { value: string }[]).map((model) => model.value)).toContain("sonnet"),
    );

    await expect(host.setEffort("high")).rejects.toThrow(
      "effort_level_unsupported",
    );
    expect(applyFlagSettings).not.toHaveBeenCalled();
    expect(envs.at(-1)?.ext.switch_error).toMatchObject({
      kind: "effort",
      requested: "high",
      reason: "effort_level_unsupported",
    });
    expect(envs.at(-1)?.ext.switch_error).not.toHaveProperty("rolled_back_to");
    expect(envs.at(-1)?.ext.pending_effort).toBeUndefined();
    releaseQuery.resolve();
    await running;
  });

  it("a rich catalog miss is unavailable instead of falling back to its default row", async () => {
    const envs: Envelope[] = [];
    const releaseQuery = deferred<void>();
    const applyFlagSettings = vi.fn(async () => {});
    const queryFn = makeQueryFn(() =>
      asQuery(
        (async function* () {
          yield msg({ type: "system", subtype: "init", model: "opus" });
          await releaseQuery.promise;
        })(),
        async () => {},
        undefined,
        {
          applyFlagSettings,
          supportedModels: async () => [
            {
              value: "default",
              displayName: "Default",
              description: "",
              supportedEffortLevels: ["low", "high"],
            } as ModelInfo,
            {
              value: "sonnet",
              displayName: "Sonnet",
              description: "",
              supportedEffortLevels: ["low", "high"],
            } as ModelInfo,
          ],
        },
      ),
    );
    const host = new AgentHost(config, {
      onState: (event) => envs.push(event),
      queryFn,
    });
    const running = host.run();
    await vi.waitFor(() =>
      expect((host.statusExtSnapshot().models as { value: string }[]).map((model) => model.value)).toContain("sonnet"),
    );

    await expect(host.setEffort("high")).rejects.toThrow(
      "effort_catalog_unavailable",
    );
    expect(applyFlagSettings).not.toHaveBeenCalled();
    expect(envs.at(-1)?.ext.switch_error).toMatchObject({
      kind: "effort",
      requested: "high",
      reason: "effort_catalog_unavailable",
    });
    expect(envs.at(-1)?.ext.pending_effort).toBeUndefined();
    releaseQuery.resolve();
    await running;
  });

  it("新modelで無効なeffortをnull clearし effort_reset を明示する", async () => {
    const envs: Envelope[] = [];
    const initConsumed = deferred<void>();
    const setModel = vi.fn(async () => {});
    const applyFlagSettings = vi.fn(async () => {});
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: "default" });
        initConsumed.resolve();
        for await (const _ of args.prompt) void _;
      }
      return asQuery(gen(), async () => {}, undefined, {
        setModel,
        applyFlagSettings,
        supportedModels: async () => modelInfos,
      });
    });
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn,
      now: () => "T",
      effortSource: "config",
      queryOptions: { effort: "high" },
    });
    const done = host.run();
    await initConsumed.promise;
    await host.setModel("haiku");
    expect(setModel).toHaveBeenCalledWith("haiku");
    expect(applyFlagSettings).toHaveBeenCalledWith({ effortLevel: null });
    expect(envs.some((e) => e.ext.effort_reset === true)).toBe(true);
    expect(envs.at(-1)?.ext.effort).toBeUndefined();
    expect(envs.at(-1)?.ext.session_capabilities).toMatchObject({
      supports_effort_switch: false,
    });
    host.close();
    await done;
  });

  it("effort reset reject は half-state を残して loud failure を出す", async () => {
    const envs: Envelope[] = [];
    const initConsumed = deferred<void>();
    const applyFlagSettings = vi.fn(async () => {
      throw new Error("clear rejected");
    });
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: "default" });
        initConsumed.resolve();
        for await (const _ of args.prompt) void _;
      }
      return asQuery(gen(), async () => {}, undefined, {
        setModel: async () => {},
        applyFlagSettings,
        supportedModels: async () => modelInfos,
      });
    });
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn,
      now: () => "T",
      effortSource: "config",
      queryOptions: { effort: "high" },
    });
    const done = host.run();
    await initConsumed.promise;
    await expect(host.setModel("haiku")).rejects.toThrow("clear rejected");
    expect(envs.at(-1)?.ext).toMatchObject({
      model: "haiku",
      effort: "high",
      switch_error: {
        kind: "effort",
        requested: "default",
        reason: "effort_reset_failed",
        rolled_back_to: "high",
      },
    });
    host.close();
    await done;
  });

  it("default host rejects effort while the catalog is only the bootstrap floor", async () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: (event) => envs.push(event),
    });
    await expect(host.setModel("default")).resolves.toBeUndefined();
    await expect(host.setEffort("high")).rejects.toThrow(
      "effort_catalog_unavailable",
    );
    expect(host.statusExtSnapshot()).toMatchObject({
      model: "default",
      session_capabilities: { supports_effort_switch: false },
    });
    expect(envs.at(-1)?.ext.switch_error).toMatchObject({
      kind: "effort",
      requested: "high",
      reason: "effort_catalog_unavailable",
    });
    expect(host.statusExtSnapshot()).not.toHaveProperty("effort");
    expect(envs.at(-1)?.ext.switch_error).not.toHaveProperty("rolled_back_to");
    expect(envs.at(-1)?.ext.pending_effort).toBeUndefined();
  });

  it("supportedModels が reject してもセッションは正常終了する", async () => {
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: "claude-x" });
        yield result("success", { result: "ok" });
      }
      return asQuery(gen(), async () => {}, undefined, {
        supportedModels: async () => {
          throw new Error("supportedModels unavailable");
        },
      });
    });
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    await expect(host.run()).resolves.toBeUndefined();
  });

  it("supportedModels() の連続失敗は上限 3 回で throttle される (ADR-0037 F6)", async () => {
    // Pins the retry semantics: init counts as trial 1, each result-driven
    // retry as one further trial. Total attempts must be exactly 3 (init +
    // 2 result retries), regardless of how many result messages follow.
    let callCount = 0;
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: "claude-x" });
        // Five result yields give five retry opportunities; only the first
        // two should actually reach supportedModels() (init already used trial
        // 1, so trials 2 and 3 land on the first two results, and trials 4-5
        // must be throttled).
        for (let i = 0; i < 5; i += 1) {
          yield result("success", { result: `t${i}` });
        }
      }
      return asQuery(gen(), async () => {}, undefined, {
        supportedModels: async () => {
          callCount += 1;
          throw new Error("supportedModels down");
        },
      });
    });
    // The give-up moment writes a diagnostic to stderr (host.ts); silence it
    // during the test so the run output stays readable. The pin below is on
    // callCount, not on stderr, because vitest's stream spies do not always
    // intercept process.stderr.write reliably.
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    try {
      await host.run();
    } finally {
      process.stderr.write = originalWrite;
    }
    expect(callCount).toBe(3);
  });

  it("supportedModels() 成功後は後続 turn で再 fetch されない", async () => {
    // Once the catalog is cached the SDK contract treats it as static per
    // session (ADR-0020); subsequent result-driven retries must short-circuit.
    let callCount = 0;
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: "claude-x" });
        yield result("success", { result: "t0" });
        yield result("success", { result: "t1" });
        yield result("success", { result: "t2" });
      }
      return asQuery(gen(), async () => {}, undefined, {
        supportedModels: async () => {
          callCount += 1;
          return modelInfos;
        },
      });
    });
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    await host.run();
    expect(callCount).toBe(1);
  });

  it("a manual refreshCatalogFor() re-fetches after the auto-retry cap (ADR-0037 F6, ADR-0039 F9 v2)", async () => {
    // The point of the manual refresh is that it MUST overcome the auto-retry
    // cap. After 3 continuous failures the host is silent; the operator's
    // refresh_models control resets count + succeeded and kicks a fresh
    // attempt. That attempt succeeds here, so callCount must be 4 (3 pre-cap
    // trials + 1 post-reset), NOT stay at 3 (which would mean the reset did
    // not actually re-open the retry path).
    let callCount = 0;
    let hostRef: AgentHost | undefined;
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: "claude-x" });
        // 3 result turns trigger auto retries 2/3; cap is reached after the
        // third failure. The 4th result carries the manual retry effect.
        yield result("success", { result: "t0" });
        yield result("success", { result: "t1" });
        // At this point auto retry is exhausted. Fire the manual refresh from
        // outside — before the loop pulls the next result.
        await Promise.resolve();
        void hostRef?.refreshCatalogFor();
        yield result("success", { result: "t2" });
      }
      return asQuery(gen(), async () => {}, undefined, {
        supportedModels: async () => {
          callCount += 1;
          // Fail the first three (init + result 0 + result 1) then succeed.
          if (callCount <= 3) throw new Error("supportedModels down");
          return modelInfos;
        },
      });
    });
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    hostRef = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    try {
      await hostRef.run();
    } finally {
      process.stderr.write = originalWrite;
    }
    expect(callCount).toBe(4);
  });

  it("inflight guard: 同 turn 内の concurrent trigger は 1 回にまとまる", async () => {
    // If init's supportedModels() await is still pending when a result
    // arrives, the second trigger must observe #modelsInflight and skip.
    // The slow mock forces the ordering deterministically.
    let callCount = 0;
    const modelsStarted = deferred<void>();
    const releaseModels = deferred<void>();
    const resultConsumed = deferred<void>();
    const mayReleaseModels = deferred<void>();
    const catalogSettled = deferred<void>();
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: "claude-x" });
        await modelsStarted.promise;
        yield result("success", { result: "ok" });
        resultConsumed.resolve();
        await mayReleaseModels.promise;
        releaseModels.resolve();
      }
      return asQuery(gen(), async () => {}, undefined, {
        supportedModels: async () => {
          callCount += 1;
          modelsStarted.resolve();
          await releaseModels.promise;
          catalogSettled.resolve();
          return modelInfos;
        },
      });
    });
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn,
      now: () => "T",
    });
    const done = host.run();
    await resultConsumed.promise;
    for (let checkpoint = 0; checkpoint < 4; checkpoint += 1) {
      await expectPendingThroughReadyMicrotasks(catalogSettled.promise);
    }
    mayReleaseModels.resolve();
    await done;
    await catalogSettled.promise;
    expect(callCount).toBe(1);
  });

  it("ext.models_error は throw で cap 到達時に立つ (ADR-0037 F6, phase-18-6)", async () => {
    // Continuous throw path: 3 failures reach the auto-retry cap; the
    // last state_change ext must carry models_error=true so a late-
    // connecting client can see the degraded state.
    const envs: Envelope[] = [];
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: "claude-x" });
        yield result("success", { result: "t0" });
        yield result("success", { result: "t1" });
      }
      return asQuery(gen(), async () => {}, undefined, {
        supportedModels: async () => {
          throw new Error("supportedModels down");
        },
      });
    });
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn,
      now: () => "T",
    });
    try {
      await host.run();
    } finally {
      process.stderr.write = originalWrite;
    }
    expect(envs.at(-1)?.ext?.models_error).toBe(true);
  });

  it("ext.models_error は null-return で cap 到達時にも立つ (ADR-0037 F6, phase-18-6)", async () => {
    // The derive-always design closes the gap in phase-18-4's catch-only
    // stderr breadcrumb: when supportedModels() returns null / undefined /
    // empty instead of throwing, the trial is still consumed and the cap is
    // still reached, so the ext flag must fire on this path too.
    const envs: Envelope[] = [];
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: "claude-x" });
        yield result("success", { result: "t0" });
        yield result("success", { result: "t1" });
      }
      return asQuery(gen(), async () => {}, undefined, {
        supportedModels: async () => null as unknown as ModelInfo[],
      });
    });
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn,
      now: () => "T",
    });
    await host.run();
    expect(envs.at(-1)?.ext?.models_error).toBe(true);
  });

  it("ext.models_error は success 後は absent (false-derive 保護)", async () => {
    // Negative case: !succeeded is the gate. If any code path accidentally
    // set the flag after a success, this test catches it.
    const envs: Envelope[] = [];
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: "claude-x" });
        yield result("success", { result: "t0" });
        yield result("success", { result: "t1" });
        yield result("success", { result: "t2" });
      }
      return asQuery(gen(), async () => {}, undefined, {
        supportedModels: async () => modelInfos,
      });
    });
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn,
      now: () => "T",
    });
    await host.run();
    for (const env of envs) {
      expect(env.ext?.models_error).toBeUndefined();
    }
  });

  it("persist alias が SDK 実測に含まれない場合は default に fallback + switch_error (ADR-0037 F8, phase-18-7)", async () => {
    // Startup persist path: queryOptions.model mirrors spawn config / env
    // KAOIRO_CLAUDE_CODE_DEFAULT_MODEL / resume snapshot. The mock catalog
    // lacks "opus[1m]", so the wrapper must swap the effective model to
    // "default" and stamp switch_error with reason=persist_alias_unknown.
    const envs: Envelope[] = [];
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: "claude-x" });
        yield result("success", { result: "ok" });
      }
      return asQuery(gen(), async () => {}, undefined, {
        supportedModels: async () => modelInfos,
      });
    });
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryOptions: { model: "opus[1m]" },
      modelSource: "config",
      queryFn,
      now: () => "T",
    });
    await host.run();
    expect(host.statusExtSnapshot()).toMatchObject({
      model: "default",
      // Paired reset — the config source that supplied the discarded alias
      // must no longer own model_source, else consumers read the fallback
      // default as an explicit config-driven pick.
      model_source: "default",
    });
    const errEnv = envs.find((e) => e.ext?.switch_error !== undefined);
    expect(errEnv?.ext?.switch_error).toMatchObject({
      kind: "model",
      requested: "opus[1m]",
      reason: "persist_alias_unknown",
      rolled_back_to: "default",
    });
  });

  it("persist alias が SDK 実測に含まれる場合は fallback を発火しない (F8 negative)", async () => {
    // "haiku" is present in modelInfos, so the F8 fallback must NOT fire.
    // Do not assert on #model itself: init.model in this mock overwrites
    // #model, which is normal (host.ts:1231). The pin here is the absence
    // of a persist-alias switch_error.
    const envs: Envelope[] = [];
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: "claude-x" });
        yield result("success", { result: "ok" });
      }
      return asQuery(gen(), async () => {}, undefined, {
        supportedModels: async () => modelInfos,
      });
    });
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryOptions: { model: "haiku" },
      modelSource: "config",
      queryFn,
      now: () => "T",
    });
    await host.run();
    for (const env of envs) {
      expect(env.ext?.switch_error).toBeUndefined();
    }
  });

  it("persist model が未指定なら validation は no-op (F8 negative, null-guard)", async () => {
    // Without queryOptions.model, #model stays null; the validation must
    // return early and never trip switch_error even if the catalog is
    // populated later.
    const envs: Envelope[] = [];
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: "claude-x" });
        yield result("success", { result: "ok" });
      }
      return asQuery(gen(), async () => {}, undefined, {
        supportedModels: async () => modelInfos,
      });
    });
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn,
      now: () => "T",
    });
    await host.run();
    for (const env of envs) {
      expect(env.ext?.switch_error).toBeUndefined();
    }
  });

  it("retry cycle integration: cap after 3 failures, then a manual refreshCatalogFor() succeeds on the 4th call, replaces ext.models and clears models_error (ADR-0037 F6, phase-18-12)", async () => {
    // The wrapper-side end-to-end of the cap → manual-retry → success path
    // that phase-18-4/5/6 built. Individual pins live in the earlier tests
    // in this describe block; this one observes the transitions together:
    // (a) callCount === 4 (init + 2 result-driven retries + 1 manual retry),
    // (b) ext.models_error present while cap held, absent after success,
    // (c) ext.models replaces the floor catalog with modelInfos on success.
    let callCount = 0;
    let hostRef: AgentHost | undefined;
    const envs: Envelope[] = [];
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: "claude-x" });
        yield result("success", { result: "t0" });
        yield result("success", { result: "t1" });
        // Cap reached after t1's retry (init=1 + t0=2 + t1=3). Fire the
        // manual refresh, which makes the 4th call.
        await Promise.resolve();
        void hostRef?.refreshCatalogFor();
        yield result("success", { result: "t2" });
      }
      return asQuery(gen(), async () => {}, undefined, {
        supportedModels: async () => {
          callCount += 1;
          if (callCount <= 3) throw new Error("supportedModels down");
          return modelInfos;
        },
      });
    });
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    hostRef = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn,
      now: () => "T",
    });
    try {
      await hostRef.run();
    } finally {
      process.stderr.write = originalWrite;
    }
    expect(callCount).toBe(4);
    // models_error must appear while cap held (after the 3rd throw). Find
    // the envelope that carries it — there must be at least one — and the
    // FINAL envelope must NOT carry it (success cleared #modelsSucceeded).
    const cappedEnv = envs.find((e) => e.ext?.models_error === true);
    expect(cappedEnv).toBeDefined();
    expect(envs.at(-1)?.ext?.models_error).toBeUndefined();
    // ext.models must eventually reflect the SDK's real catalog, not the
    // floor default. The final envelope must carry the modelInfos shape.
    const finalModels = envs.at(-1)?.ext?.models as
      { value: string }[] | undefined;
    expect(finalModels?.map((m) => m.value)).toEqual(
      modelInfos.map((m) => m.value),
    );
  });

  it("init → success で ext.models は BOOTSTRAP floor から SDK 実測へ置換される (phase-18-12)", async () => {
    // Complements the retry-cycle test: pins the healthy-path substitution
    // sequence — first observable state carries the floor catalog, and by
    // the time supportedModels() has succeeded and a further state_change
    // fires, ext.models is the SDK's actual catalog. No models_error ever
    // fires on this path.
    const envs: Envelope[] = [];
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: "claude-x" });
        yield assistant([{ type: "text", text: "warm-up" }]);
        yield result("success", { result: "ok" });
        // Trailing chunk gives one more state_change after the fire-and-
        // forget supportedModels() has settled, so the last envelope
        // definitely carries the SDK-replaced catalog.
        yield assistant([{ type: "text", text: "post-refresh" }]);
      }
      return asQuery(gen(), async () => {}, undefined, {
        supportedModels: async () => modelInfos,
      });
    });
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      queryFn,
      now: () => "T",
    });
    await host.run();
    // First observable envelope carries the BOOTSTRAP floor (default only).
    const firstModels = envs[0]?.ext?.models as { value: string }[] | undefined;
    expect(firstModels?.map((m) => m.value)).toEqual(["default"]);
    // Final envelope carries the SDK-measured catalog after refresh success.
    const finalModels = envs.at(-1)?.ext?.models as
      { value: string }[] | undefined;
    expect(finalModels?.map((m) => m.value)).toEqual(
      modelInfos.map((m) => m.value),
    );
    // Healthy path never trips models_error.
    for (const env of envs) {
      expect(env.ext?.models_error).toBeUndefined();
    }
  });
});

describe("AgentHost — display_name rename (issue #187 段階3, revised issue #209 D19/D23)", () => {
  // A FRESH object per call, NOT a shared const — `renameDisplayName`
  // reassigns `#config.display_name`, and `AgentHost` holds the SAME
  // object reference it was constructed with (no clone). A single const
  // reused across both `it` blocks below would let the first test's
  // rename mutate the object the second test starts from (review round1
  // finding: the module-level `config` fixture problem this was meant to
  // avoid, reproduced one scope level down against a shared per-describe
  // const instead).
  function freshRenameConfig(): WrapperConfig {
    return {
      agent_id: "test.rename-agent",
      persona: { id: "p", name: "P", sprite_set: "p" },
      display_name: "P",
      server_url: "ws://localhost:4000/wrapper",
    };
  }

  it("revision が新しければ display_name を更新し state_change を即時再送する。persona は不変", () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(freshRenameConfig(), {
      onState: (e) => envs.push(e),
      queryFn: makeQueryFn(() => {
        async function* gen(): AsyncGenerator<SDKMessage, void> {}
        return asQuery(gen());
      }),
      now: () => "T",
    });

    host.renameDisplayName("P(改名)", 1);

    expect(envs.at(-1)?.display_name).toBe("P(改名)");
    // persona (canonical) は issue #209 D19 のとおり rename では一切
    // 変わらない — id / name / sprite_set すべて。
    expect(envs.at(-1)?.persona).toEqual({
      id: "p",
      name: "P",
      sprite_set: "p",
    });
  });

  it("revision が現在値以下なら無視し state_change を再送しない (D15)", () => {
    const envs: Envelope[] = [];
    const host = new AgentHost(freshRenameConfig(), {
      onState: (e) => envs.push(e),
      queryFn: makeQueryFn(() => {
        async function* gen(): AsyncGenerator<SDKMessage, void> {}
        return asQuery(gen());
      }),
      now: () => "T",
    });

    host.renameDisplayName("先勝ち", 2);
    expect(envs).toHaveLength(1);

    // revision 2 が既に適用済みなので、同revisionの再送 (join直後syncと
    // live relayが重複到達した場合など、issue #209 D22 の dual-emit も
    // 同型) も、より古いrevisionの遅延到着 (D15: 2つのrename_agentが
    // ブロードキャスト順序を入れ替えて到着) も両方無視される。
    host.renameDisplayName("同revision再送", 2);
    host.renameDisplayName("古いrevision", 1);

    expect(envs).toHaveLength(1);
    expect(envs.at(-1)?.display_name).toBe("先勝ち");
  });
});

describe("AgentHost — ファイルアップロード (ADR-0025)", () => {
  // Stub the image downsizer with a pass-through so dispatch / E2E tests
  // can ride synthetic byte arrays (sharp would reject "image/png" claims
  // that are not real PNG headers). The real SharpImageDownsizer keeps its
  // own coverage in upload.test.ts where the fixtures are sharp-generated.
  beforeEach(() => {
    setDefaultImageDownsizer({
      fit: async (bytes, mime) => ({ bytes, mime }),
    });
  });
  afterEach(() => {
    setDefaultImageDownsizer(new SharpImageDownsizer());
  });

  /** queryFn that drains args.prompt into `captured` and yields nothing —
   *  lets a test inspect the SDKUserMessage list the host queued. */
  function captureQueryFn(captured: SDKUserMessage[]): QueryFn {
    return makeQueryFn((args) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        for await (const m of args.prompt) captured.push(m);
      }
      return asQuery(gen());
    });
  }

  const png = (size = 3) => ({
    upload_id: "u1",
    filename: "a.png",
    mime: "image/png",
    size,
    chunks: 1,
  });

  it.each([
    ["  inspect this  ", "  inspect this  "],
    ["", "(attachment file only)"],
  ])("sends the image followed by the instruction for %j", async (body, expected) => {
    const captured: SDKUserMessage[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn: captureQueryFn(captured),
      now: () => "T",
    });
    const done = host.run();
    host.attachOpen(png(3));
    host.attachChunk(buildChunkPayload("u1", 0, new Uint8Array([1, 2, 3])));
    host.attachClose("u1");
    await host.send(body, ["u1"]);
    host.close();
    await done;

    expect(captured.length).toBe(1);
    expect(captured[0]!.message.content).toEqual([
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: Buffer.from([1, 2, 3]).toString("base64"),
        },
      },
      { type: "text", text: expected },
    ]);
  });

  it.each([
    { body: "", ids: undefined }, { body: "  ", ids: undefined },
    { body: "", ids: [] }, { body: "  ", ids: [] },
  ])("keeps the string input without uploads: %j", async ({ body, ids }) => {
    const captured: SDKUserMessage[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn: captureQueryFn(captured),
    });
    const done = host.run();
    await host.send(body, ids);
    host.close();
    await done;
    expect(captured.map(message => message.message.content)).toEqual([body]);
  });

  it("添付なしの send は string content の従来挙動", async () => {
    const captured: SDKUserMessage[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn: captureQueryFn(captured),
      now: () => "T",
    });
    const done = host.run();
    host.send("hello");
    host.close();
    await done;
    expect(captured[0]!.message.content).toBe("hello");
  });

  it("attachOpen の不正 MIME は attach_rejected を発火しエントリは作らない", async () => {
    const rejected: Envelope[] = [];
    const captured: SDKUserMessage[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onAttachRejected: (e) => rejected.push(e),
      queryFn: captureQueryFn(captured),
      now: () => "T",
    });
    const done = host.run();
    host.attachOpen({
      upload_id: "bad",
      filename: "x.zip",
      mime: "application/zip",
      size: 10,
      chunks: 1,
    });
    // No entry was created — subsequent chunks are dropped silently.
    host.attachChunk(buildChunkPayload("bad", 0, new Uint8Array([1])));
    host.attachClose("bad");
    host.close();
    await done;

    expect(rejected.length).toBe(1);
    expect(rejected[0]!.type).toBe("attach_rejected");
    expect(rejected[0]!.payload).toMatchObject({
      upload_id: "bad",
      reason: "mime_denied",
    });
  });

  it("attachOpen の上限超サイズは attach_rejected (size_over)", async () => {
    const rejected: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onAttachRejected: (e) => rejected.push(e),
      queryFn: captureQueryFn([]),
      now: () => "T",
    });
    const done = host.run();
    host.attachOpen({
      upload_id: "big",
      filename: "big.png",
      mime: "image/png",
      size: 1024 * 1024 * 1024, // 1 GB > 128 MB protocol cap
      chunks: 1,
    });
    host.close();
    await done;
    expect(rejected.length).toBe(1);
    expect(rejected[0]!.payload).toMatchObject({
      upload_id: "big",
      reason: "size_over",
    });
  });

  it("attachClose 時に欠損 chunk があれば attach_rejected (timeout) + エントリ破棄", async () => {
    const rejected: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onAttachRejected: (e) => rejected.push(e),
      queryFn: captureQueryFn([]),
      now: () => "T",
    });
    const done = host.run();
    host.attachOpen({ ...png(5), chunks: 2 });
    host.attachChunk(buildChunkPayload("u1", 0, new Uint8Array([1, 2, 3])));
    // chunk 1 を送らずに close
    host.attachClose("u1");
    host.close();
    await done;
    expect(rejected[0]!.payload).toMatchObject({
      upload_id: "u1",
      reason: "timeout",
    });
  });

  it("未知 attachment_id を送ろうとすると instruction_rejected", async () => {
    const captured: SDKUserMessage[] = [];
    const rejected: Envelope[] = [];
    const states: string[] = [];
    const host = new AgentHost(config, {
      onState: (e) => states.push(e.state),
      onInstructionRejected: (e) => rejected.push(e),
      queryFn: captureQueryFn(captured),
      now: () => "T",
    });
    const done = host.run();
    host.send("見て", ["nope"]);
    host.close();
    await done;

    expect(captured.length).toBe(0); // not queued
    expect(rejected.length).toBe(1);
    expect(rejected[0]!.type).toBe("instruction_rejected");
    expect(rejected[0]!.payload).toMatchObject({
      attachment_ids: ["nope"],
      reason: "timeout",
    });
    // No sending state — the turn was atomically aborted before #apply.
    expect(states).not.toContain("sending");
  });

  it("addition test: 添付付き send が成功すれば uploads は消費されて再利用不可", async () => {
    const captured: SDKUserMessage[] = [];
    const rejected: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onInstructionRejected: (e) => rejected.push(e),
      queryFn: captureQueryFn(captured),
      now: () => "T",
    });
    const done = host.run();
    host.attachOpen(png(2));
    host.attachChunk(buildChunkPayload("u1", 0, new Uint8Array([1, 2])));
    host.attachClose("u1");
    await host.send("a", ["u1"]); // consumes
    await host.send("b", ["u1"]); // u1 no longer in pendingUploads -> rejected
    host.close();
    await done;
    expect(captured.length).toBe(1);
    expect(rejected.length).toBe(1);
  });

  it("attach_close 成功後の attach_chunk は sealed で破棄(再書き込み防止)", async () => {
    const captured: SDKUserMessage[] = [];
    const rejected: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onAttachRejected: (e) => rejected.push(e),
      queryFn: captureQueryFn(captured),
      now: () => "T",
    });
    const done = host.run();
    host.attachOpen(png(3));
    host.attachChunk(buildChunkPayload("u1", 0, new Uint8Array([1, 2, 3])));
    host.attachClose("u1"); // seals
    // 攻撃者再送: 同一 chunk_index で異なる中身 — sealed で無視される
    host.attachChunk(buildChunkPayload("u1", 0, new Uint8Array([9, 9, 9])));
    await host.send("", ["u1"]);
    host.close();
    await done;

    expect(rejected.length).toBe(0); // chunk silently dropped
    const block = (
      captured[0]!.message.content as unknown as Array<{
        source?: { data: string };
      }>
    )[0];
    expect(block?.source?.data).toBe(Buffer.from([1, 2, 3]).toString("base64"));
  });

  it("declared サイズ超過の累積 chunk は attach_rejected(size_over)+ エントリ破棄", async () => {
    const rejected: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onAttachRejected: (e) => rejected.push(e),
      queryFn: captureQueryFn([]),
      now: () => "T",
    });
    const done = host.run();
    host.attachOpen({ ...png(2), chunks: 2 }); // declared size 2
    host.attachChunk(buildChunkPayload("u1", 0, new Uint8Array([1, 2])));
    // chunk 1 で累積 4 byte に乗ろうとする — declared(2) 超過で reject
    host.attachChunk(buildChunkPayload("u1", 1, new Uint8Array([3, 4])));
    // エントリは破棄、後続 chunk も無視
    host.attachChunk(buildChunkPayload("u1", 1, new Uint8Array([5, 6])));
    host.close();
    await done;
    expect(rejected.length).toBe(1);
    expect(rejected[0]!.payload).toMatchObject({
      upload_id: "u1",
      reason: "size_over",
    });
  });

  it("tickGC は addedAt + TTL を超えたエントリを timeout で drop (F13)", async () => {
    let t = 1_000_000;
    const rejected: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onAttachRejected: (e) => rejected.push(e),
      queryFn: captureQueryFn([]),
      now: () => "T",
      nowMs: () => t,
    });
    const done = host.run();
    host.attachOpen({
      upload_id: "old",
      filename: "x.png",
      mime: "image/png",
      size: 1,
      chunks: 1,
    });
    // Advance past TTL — use the exported constant so a TTL change in
    // upload.ts cannot silently keep this test green at the old boundary.
    t += PENDING_UPLOAD_TTL_MS + 1_000;
    host.attachOpen({
      upload_id: "fresh",
      filename: "y.png",
      mime: "image/png",
      size: 1,
      chunks: 1,
    });
    host.tickGC();
    host.close();
    await done;

    // 'old' は TTL 超え、 'fresh' は同じ tick(中の addedAt) なので残る
    expect(rejected.length).toBe(1);
    expect(rejected[0]!.payload).toMatchObject({
      upload_id: "old",
      reason: "timeout",
    });
  });

  it("tickGC は TTL 未満なら no-op", async () => {
    let t = 1_000_000;
    const rejected: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onAttachRejected: (e) => rejected.push(e),
      queryFn: captureQueryFn([]),
      now: () => "T",
      nowMs: () => t,
    });
    const done = host.run();
    host.attachOpen({
      upload_id: "u",
      filename: "x.png",
      mime: "image/png",
      size: 1,
      chunks: 1,
    });
    t += 60_000; // 1 min — well under 5 min TTL
    host.tickGC();
    host.close();
    await done;
    expect(rejected).toEqual([]);
  });

  it("interrupt は pending_uploads を全 drop し attach_rejected{interrupted} を per-id 発火 (F11)", async () => {
    const rejected: Envelope[] = [];
    const interruptSpy = vi.fn(async () => {});
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        for await (const _ of args.prompt) void _;
      }
      return asQuery(gen(), interruptSpy);
    });
    const host = new AgentHost(config, {
      onState: () => {},
      onAttachRejected: (e) => rejected.push(e),
      queryFn,
      now: () => "T",
    });
    const done = host.run();
    host.attachOpen({
      upload_id: "ua",
      filename: "a.png",
      mime: "image/png",
      size: 1,
      chunks: 1,
    });
    host.attachOpen({
      upload_id: "ub",
      filename: "b.png",
      mime: "image/png",
      size: 1,
      chunks: 1,
    });
    // Close 前なので sealed ではないが、 interrupt は sealed 問わず全 drop
    await host.interrupt();
    host.close();
    await done;

    expect(interruptSpy).toHaveBeenCalledOnce();
    // 2 件分の interrupted reject(順序は Map イテレーション順)
    expect(rejected.length).toBe(2);
    expect(
      rejected.map((e) => (e.payload as { reason: string }).reason),
    ).toEqual(["interrupted", "interrupted"]);
    expect(
      new Set(
        rejected.map((e) => (e.payload as { upload_id: string }).upload_id),
      ),
    ).toEqual(new Set(["ua", "ub"]));
  });

  it("interrupt は sealed 済みエントリも drop する", async () => {
    // Close 後の sealed エントリも pending_uploads に残っているので
    // interrupt の対象になる。 unsealed の loop と同じ keys() 走査でも
    // sealed 経路の coverage を直接 担保する。
    const rejected: Envelope[] = [];
    const interruptSpy = vi.fn(async () => {});
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        for await (const _ of args.prompt) void _;
      }
      return asQuery(gen(), interruptSpy);
    });
    const host = new AgentHost(config, {
      onState: () => {},
      onAttachRejected: (e) => rejected.push(e),
      queryFn,
      now: () => "T",
    });
    const done = host.run();
    host.attachOpen(png(2));
    host.attachChunk(buildChunkPayload("u1", 0, new Uint8Array([1, 2])));
    host.attachClose("u1"); // seals
    await host.interrupt();
    host.close();
    await done;

    expect(interruptSpy).toHaveBeenCalledOnce();
    expect(rejected.length).toBe(1);
    expect(rejected[0]!.payload).toMatchObject({
      upload_id: "u1",
      reason: "interrupted",
    });
  });

  it("interrupt は pending_uploads 空なら attach_rejected を出さない(前方互換)", async () => {
    const rejected: Envelope[] = [];
    const interruptSpy = vi.fn(async () => {});
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        for await (const _ of args.prompt) void _;
      }
      return asQuery(gen(), interruptSpy);
    });
    const host = new AgentHost(config, {
      onState: () => {},
      onAttachRejected: (e) => rejected.push(e),
      queryFn,
      now: () => "T",
    });
    const done = host.run();
    await host.interrupt();
    host.close();
    await done;
    expect(interruptSpy).toHaveBeenCalledOnce();
    expect(rejected).toEqual([]);
  });

  it("chunk_index >= meta.chunks は無視(out-of-bounds)", async () => {
    const rejected: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onAttachRejected: (e) => rejected.push(e),
      queryFn: captureQueryFn([]),
      now: () => "T",
    });
    const done = host.run();
    host.attachOpen({ ...png(1), chunks: 1 });
    // chunk_index=5 は宣言された 1 chunk を超えるので無視
    host.attachChunk(buildChunkPayload("u1", 5, new Uint8Array([1, 2, 3])));
    host.close();
    await done;
    expect(rejected.length).toBe(0);
  });

  it("in-flight 上限(20)に達した attachOpen は count_over で reject", async () => {
    const rejected: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onAttachRejected: (e) => rejected.push(e),
      queryFn: captureQueryFn([]),
      now: () => "T",
    });
    const done = host.run();
    // 20 件まで受理(chunks=1 のまま close せず in-flight に積む)
    for (let i = 0; i < 20; i++) {
      host.attachOpen({
        upload_id: `u${i}`,
        filename: `a${i}.png`,
        mime: "image/png",
        size: 1,
        chunks: 1,
      });
    }
    // 21 件目は cap で reject
    host.attachOpen({
      upload_id: "u20",
      filename: "overflow.png",
      mime: "image/png",
      size: 1,
      chunks: 1,
    });
    host.close();
    await done;
    expect(rejected.length).toBe(1);
    expect(rejected[0]!.payload).toMatchObject({
      upload_id: "u20",
      reason: "count_over",
    });
  });

  it("application/pdf の添付は fit-to-SDK 後 document block として SDK へ渡る", async () => {
    const { PDFDocument } = await import("pdf-lib");
    const pdf = await PDFDocument.create();
    pdf.addPage([612, 792]).drawText("hi");
    const body = await pdf.save();

    const captured: SDKUserMessage[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn: captureQueryFn(captured),
      now: () => "T",
    });
    const done = host.run();
    host.attachOpen({
      upload_id: "u1",
      filename: "report.pdf",
      mime: "application/pdf",
      size: body.byteLength,
      chunks: 1,
    });
    host.attachChunk(buildChunkPayload("u1", 0, body));
    host.attachClose("u1");
    await host.send("レビューして", ["u1"]);
    host.close();
    await done;

    expect(captured.length).toBe(1);
    const content = captured[0]!.message.content as Array<{
      type: string;
      source?: { media_type?: string };
      text?: string;
    }>;
    expect(content[0]?.type).toBe("document");
    expect(content[0]?.source?.media_type).toBe("application/pdf");
    expect(content[1]).toEqual({ type: "text", text: "レビューして" });
  });

  it("text/plain の添付は text block(filename prefix 付き)として SDK へ渡る", async () => {
    const captured: SDKUserMessage[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn: captureQueryFn(captured),
      now: () => "T",
    });
    const done = host.run();
    const body = new TextEncoder().encode("hello\nworld");
    host.attachOpen({
      upload_id: "u1",
      filename: "greet.txt",
      mime: "text/plain",
      size: body.byteLength,
      chunks: 1,
    });
    host.attachChunk(buildChunkPayload("u1", 0, body));
    host.attachClose("u1");
    await host.send("これ要約して", ["u1"]);
    host.close();
    await done;

    expect(captured.length).toBe(1);
    expect(captured[0]!.message.content).toEqual([
      { type: "text", text: "[file: greet.txt]\nhello\nworld" },
      { type: "text", text: "これ要約して" },
    ]);
  });

  it("合計 base64 サイズが 32 MB 超なら total_request_over で reject(消費せず)", async () => {
    // 合計 32 MB 超を 1 件の text 添付で再現する(text block は raw、
    // image/document は base64 後だが、 wireSize 計算は同じ式)。 text
    // bytes 33 MB → renderTextBlock が 1 MB に truncate → 約 1 MB の
    // text block しか出来ない、 のでこのケースは合計超えない。 そこで
    // 直接 image branch を使う: pass-through downsizer 越しに 33 MB の
    // image bytes を仕立て、 base64 後 ~44 MB で 32 MB 超を踏ませる。
    setDefaultImageDownsizer({
      fit: async (bytes, mime) => ({ bytes, mime }),
    });
    const captured: SDKUserMessage[] = [];
    const rejected: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onInstructionRejected: (e) => rejected.push(e),
      queryFn: captureQueryFn(captured),
      now: () => "T",
    });
    const done = host.run();
    const bigChunk = new Uint8Array(33 * 1024 * 1024);
    host.attachOpen({
      upload_id: "u1",
      filename: "big.png",
      mime: "image/png",
      size: bigChunk.byteLength,
      chunks: 1,
    });
    host.attachChunk(buildChunkPayload("u1", 0, bigChunk));
    host.attachClose("u1");
    await host.send("見て", ["u1"]);
    // 非消費の証拠: 直後に再 send しても resolveAttachments が同じ
    // upload_id を見つけ、 同じ total_request_over で再 reject される。
    // 消費されていたら 2 回目は timeout (unknown upload_id) で reject
    // されるので、 reason の同一性 = 非消費 atomicity の証明。
    await host.send("もう一度", ["u1"]);
    host.close();
    await done;

    expect(captured.length).toBe(0); // not queued
    expect(rejected.length).toBe(2);
    expect(rejected[0]!.payload).toMatchObject({
      attachment_ids: ["u1"],
      reason: "total_request_over",
    });
    expect(rejected[1]!.payload).toMatchObject({
      attachment_ids: ["u1"],
      reason: "total_request_over",
    });
  });

  it("instruction の attachment_ids が 10 件超なら count_over で reject(消費せず)", async () => {
    const captured: SDKUserMessage[] = [];
    const rejected: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      onInstructionRejected: (e) => rejected.push(e),
      queryFn: captureQueryFn(captured),
      now: () => "T",
    });
    const done = host.run();
    // 11 件のダミー id を渡す(pending_uploads 不在でも cap が先に弾く)
    const ids = Array.from({ length: 11 }, (_, i) => `u${i}`);
    host.send("見て", ids);
    host.close();
    await done;
    expect(captured.length).toBe(0);
    expect(rejected.length).toBe(1);
    expect(rejected[0]!.payload).toMatchObject({
      attachment_ids: ids,
      reason: "count_over",
    });
  });

  it("issue #236: attachment render 中に close された send は queue に入らず reject する", async () => {
    let renderStarted!: () => void;
    const rendering = new Promise<void>((resolve) => {
      renderStarted = resolve;
    });
    let finishRender!: () => void;
    const renderHeld = new Promise<void>((resolve) => {
      finishRender = resolve;
    });
    setDefaultImageDownsizer({
      fit: async (bytes, mime) => {
        renderStarted();
        await renderHeld;
        return { bytes, mime };
      },
    });
    const captured: SDKUserMessage[] = [];
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn: captureQueryFn(captured),
      now: () => "T",
    });
    host.attachOpen(png(3));
    host.attachChunk(buildChunkPayload("u1", 0, new Uint8Array([1, 2, 3])));
    host.attachClose("u1");

    const sending = host.send(
      "rendering",
      ["u1"],
      ["cid-render"],
      "render-token",
    );
    await rendering;
    host.close();
    finishRender();

    await expect(sending).rejects.toThrow("agent host is closed");
    await host.run();
    expect(captured).toEqual([]);
  });
});

// Resume privilege restoration regression pin (ADR-0014 F1 追補,
// resume-privilege-restoration 藤 P0). The wrapper reads
// `config.permission_mode` at init time and hands it to the SDK; the
// actual apply happens on the runner side (`applyResumeSnapshot`).
// This fixture confirms the wrapper doesn't silently downgrade the
// restored value.
describe("resume privilege restoration (P0 pin)", () => {
  it("config.permission_mode=bypassPermissions を SDK options に受け渡し allowDangerouslySkip も立てる", async () => {
    let captured!: Options;
    const queryFn = makeQueryFn((args: QueryArgs) => {
      captured = args.options;
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(
      { ...config, permission_mode: "bypassPermissions" },
      { onState: () => {}, queryFn, now: () => "T" },
    );
    await host.run();
    expect(captured.permissionMode).toBe("bypassPermissions");
    expect(captured.allowDangerouslySkipPermissions).toBe(true);
  });

  it("resumeSnapshot と effective が一致すれば resume_drift は空 (permission_mode)", async () => {
    const states: Envelope[] = [];
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(
      { ...config, permission_mode: "bypassPermissions" },
      {
        onState: (event) => states.push(event),
        queryFn,
        // Runner が同じ値を config へも snapshot へも渡す想定。
        resumeSnapshot: { permission_mode: "bypassPermissions" },
        now: () => "T",
      },
    );
    await host.run();
    const last = states.at(-1);
    // permission_mode field は drift entry に載らない (同値)。
    const drift = last?.ext.resume_drift as { field: string }[] | undefined;
    expect(
      drift?.some((entry) => entry.field === "permission_mode"),
    ).toBeFalsy();
    expect(last?.ext.resume_snapshot).toEqual({
      permission_mode: "bypassPermissions",
    });
  });
});

// Phase-23 (ADR-0014 F1 追補「P1 pair-aware apply」). The runner now
// restores model / effort / *_source alongside the P0 privilege axes on
// resume. This regression pin confirms the AgentHost surfaces those
// restored pairs verbatim on the whoami / effective projection and does
// not emit them as drift when the snapshot matches the effective values.
describe("resume model/effort restoration (P1 pair-aware pin)", () => {
  it("Case 3 explicit source (launch) が effective に stamp され drift が空", async () => {
    const states: Envelope[] = [];
    const queryFn = makeQueryFn(() => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(
      { ...config },
      {
        onState: (event) => states.push(event),
        queryFn,
        // Runner が pair rule Case 3 で source=launch を preserve して届けた想定。
        queryOptions: { model: "opus[1m]", effort: "high" },
        modelSource: "launch",
        effortSource: "launch",
        resumeSnapshot: {
          model: "opus[1m]",
          model_source: "launch",
          effort: "high",
          effort_source: "launch",
        },
        now: () => "T",
      },
    );
    // whoami は resume 由来 source を effective として返す。
    expect(host.statusSnapshot()).toMatchObject({
      model: "opus[1m]",
      model_source: "launch",
      effort: "high",
      effort_source: "launch",
    });
    await host.run();
    const last = states.at(-1);
    const drift = last?.ext.resume_drift as { field: string }[] | undefined;
    expect(
      drift?.some(
        (entry) =>
          entry.field === "model" ||
          entry.field === "model_source" ||
          entry.field === "effort" ||
          entry.field === "effort_source",
      ),
    ).toBeFalsy();
    expect(last?.ext.resume_snapshot).toEqual({
      model: "opus[1m]",
      model_source: "launch",
      effort: "high",
      effort_source: "launch",
    });
  });
});

// Phase-23 dogfood 回帰対策 (ADR-0014 F1 追補 P1「launch pin vs display hint」).
// runner の 5-case pair rule Case 2 (source=default) は config.model /
// config.effort を unset するが、config.resume_snapshot には sanitize 通過
// した (value, source="default") ペアが保持されている。AgentHost は
// constructor でこの pair を display hint として consume し、SDK Query の
// options には source="default" gate で pin しない (SDK 委任継続)。
describe("resume Case 2 display hint fallback (P1 dogfood 回帰対策)", () => {
  it("queryOptions absent + resume_snapshot default pair → this.#model 復元、Options に非 pin", async () => {
    let captured!: Options;
    const queryFn = makeQueryFn((args: QueryArgs) => {
      captured = args.options;
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(
      { ...config },
      {
        onState: () => {},
        queryFn,
        // queryOptions.model / .effort は Case 2 で unset された想定
        // modelSource / effortSource も CLI resolver から undefined を受ける
        resumeSnapshot: {
          model: "opus[1m]",
          model_source: "default",
          effort: "high",
          effort_source: "default",
        },
        now: () => "T",
      },
    );
    // whoami は hint 復元で model / effort / source を stamp
    expect(host.statusSnapshot()).toMatchObject({
      model: "opus[1m]",
      model_source: "default",
      effort: "high",
      effort_source: "default",
    });
    await host.run();
    // source="default" は SDK Options に pin されない (SDK 委任継続)
    expect(captured.model).toBeUndefined();
    expect(captured.effort).toBeUndefined();
  });

  it("Case 3 explicit source (queryOptions.model set) は hint fallback より優先、SDK Options に pin される", async () => {
    let captured!: Options;
    const queryFn = makeQueryFn((args: QueryArgs) => {
      captured = args.options;
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield result("success", { result: "ok" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(
      { ...config },
      {
        onState: () => {},
        queryFn,
        queryOptions: { model: "sonnet", effort: "medium" },
        modelSource: "launch",
        effortSource: "launch",
        // resume_snapshot は別の hint を持っていても explicit が優先
        resumeSnapshot: {
          model: "opus[1m]",
          model_source: "default",
          effort: "high",
          effort_source: "default",
        },
        now: () => "T",
      },
    );
    expect(host.statusSnapshot()).toMatchObject({
      model: "sonnet",
      model_source: "launch",
      effort: "medium",
      effort_source: "launch",
    });
    await host.run();
    expect(captured.model).toBe("sonnet");
    expect(captured.effort).toBe("medium");
  });

  it("resume_snapshot.effort が CLAUDE_EFFORT_LEVELS 外なら pair drop + warn", async () => {
    const stderrWrites: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown) => {
      stderrWrites.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      const host = new AgentHost(
        { ...config },
        {
          onState: () => {},
          resumeSnapshot: {
            model: "opus[1m]",
            model_source: "default",
            effort: "godmode", // catalog 外
            effort_source: "default",
          },
        },
      );
      // model hint は復元、effort はペア drop
      expect(host.statusSnapshot()).toMatchObject({
        model: "opus[1m]",
        model_source: "default",
      });
      expect(host.statusSnapshot()).not.toHaveProperty("effort");
      expect(host.statusSnapshot()).not.toHaveProperty("effort_source");
      expect(
        stderrWrites.some((s) =>
          s.includes("unsupported claude-code effort hint"),
        ),
      ).toBe(true);
    } finally {
      process.stderr.write = originalWrite;
    }
  });

  // 藤 3 次 review R6 + R4 統合: bootstrap default fallback ではなく、
  // 現実的な runner-transported catalog (default alias 無し、hint model
  // だけ含む) を渡した状態で hint 復元後の button 契約と persist_alias
  // 非発火を同時 pin する。dogfood 実機で観測された「両 engine effort
  // 切替ボタン非表示」の直接原因は、live catalog に default alias が
  // 含まれず active model = null かつ fallback default も見つからず
  // effortLevels=[] になるケース。bootstrap 依存 test では再現できない。
  it("現実的 catalog (default 無し) + default hint 復元 → supports_effort_switch=true (R6) & persist_alias_unknown 非発火 (R4)", async () => {
    const envs: Envelope[] = [];
    const catalogSettled = deferred<void>();
    const sdkCatalog: ModelInfo[] = [
      {
        value: "opus[1m]",
        displayName: "Opus 1M",
        description: "SDK-measured Opus 1M",
        supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        value: "sdk-catalog-only",
        displayName: "SDK Catalog Only",
        description: "Absent from the runner catalog",
        supportedEffortLevels: ["low"],
      },
    ];
    const supportedModels = vi.fn(
      () =>
        new Promise((resolve) => {
          queueMicrotask(() => {
            resolve(sdkCatalog);
            queueMicrotask(catalogSettled.resolve);
          });
        }),
    );
    const queryFn = makeQueryFn((args: QueryArgs) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: "opus[1m]" });
        for await (const _ of args.prompt) void _;
      }
      return asQuery(gen(), async () => {}, undefined, {
        supportedModels,
      });
    });
    const host = new AgentHost(
      {
        ...config,
        // runner-transported live catalog: default alias 無し、hint model
        // だけ含む realistic な shape (typical: ADR-0039 F9 追補が cache
        // する Claude 実 model list)。
        claude_engine_catalog: [
          {
            value: "opus[1m]",
            display_name: "Opus 1M",
            effort_levels: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
      },
      {
        onState: (e) => envs.push(e),
        queryFn,
        // queryOptions.model / effort は Case 2 で unset された想定 —
        // 実 dogfood のシナリオ: config.model / config.effort どちらも
        // 未設定、resolve*Sources は modelSource/effortSource=undefined を返す。
        resumeSnapshot: {
          model: "opus[1m]",
          model_source: "default",
          effort: "high",
          effort_source: "default",
        },
        now: () => "T",
      },
    );
    // hint 復元 (constructor 直後)
    expect(host.statusSnapshot()).toMatchObject({
      model: "opus[1m]",
      model_source: "default",
      effort: "high",
      effort_source: "default",
    });
    // R6: statusExt.models に active model が存在、active entry の
    // effort_levels 非空、UI 側 gate が通る supports_effort_switch=true。
    const initial = host.statusExtSnapshot();
    const models = initial.models as Array<{
      value: string;
      effort_levels?: string[];
    }>;
    const active = models.find((m) => m.value === "opus[1m]");
    expect(active).toBeDefined();
    expect(active?.effort_levels?.length ?? 0).toBeGreaterThan(0);
    const caps = initial.session_capabilities as Record<string, unknown>;
    expect(caps.supports_effort_switch).toBe(true);
    // R4: SDK init を trigger → #refreshSupportedModels → 内部で
    // #validatePersistModelAgainstCatalog が回る。default hint は
    // #persistedModel に載っていないため validation は早期 return し、
    // switch_error(persist_alias_unknown) は発火しない。
    const done = host.run();
    await catalogSettled.promise;
    expect(host.statusExtSnapshot().models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "sdk-catalog-only" }),
      ]),
    );
    const persistUnknownErrors = envs
      .map((e) => e.ext.switch_error)
      .filter(
        (se) =>
          se !== undefined &&
          (se as { reason?: string }).reason === "persist_alias_unknown",
      );
    expect(persistUnknownErrors).toEqual([]);
    // supportedModels が呼ばれたことも確認 (refresh 経路が実行された)。
    expect(supportedModels).toHaveBeenCalled();
    host.close();
    await done;
  });
});

describe("AgentHost — SDK-side model fallback (issue #363)", () => {
  // Account catalog as the SDK reports it (measured on 0.3.258): an alias
  // value resolves to the suffixed canonical id, which is also what init /
  // context usage report back.
  const catalog = [
    { value: "opus[1m]", displayName: "Opus (1M)", description: "o", resolvedModel: "claude-opus-5[1m]" },
    { value: "default", displayName: "Default", description: "d", resolvedModel: "claude-opus-5[1m]" },
    { value: "haiku", displayName: "Haiku", description: "h", resolvedModel: "claude-haiku-4-5" },
  ];
  const refusalFallback = (over: Record<string, unknown> = {}): SDKMessage =>
    msg({
      type: "system",
      subtype: "model_refusal_fallback",
      trigger: "refusal",
      direction: "retry",
      scope: "session",
      original_model: "claude-opus-5[1m]",
      fallback_model: "claude-opus-4-8",
      api_refusal_category: "cyber",
      content: "Opus 5 (1M context)'s safeguards flagged this message. Switched to Opus 4.8.",
      uuid: "u-1",
      session_id: "s-1",
      ...over,
    });
  /** t8 invariant: the display-only source never reaches the snapshot. */
  const effectiveNeverFallback = (envs: Envelope[]): boolean =>
    envs.every(
      (e) => (e.ext?.effective as { model_source?: unknown } | undefined)?.model_source !== "fallback",
    );

  function liveHost(params: {
    pin?: string;
    source?: "config" | "env";
    initModel: string;
    /** null = supportedModels() throws; a function defers the catalog. */
    catalog?: unknown[] | null | (() => Promise<unknown[]>);
    usageModel?: string;
  }) {
    const envs: Envelope[] = [];
    const logs: Envelope[] = [];
    const warnings: string[] = [];
    const initConsumed = deferred<void>();
    const feed = signalQueue();
    const queued: SDKMessage[] = [];
    let usageModel = params.usageModel;
    let seenOptions: Options | undefined;
    const queryFn = makeQueryFn((args: QueryArgs) => {
      seenOptions = args.options;
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        yield msg({ type: "system", subtype: "init", model: params.initModel, cwd: "/repo" });
        initConsumed.resolve();
        for (;;) {
          await feed.wait();
          const next = queued.shift();
          if (next === undefined) return;
          yield next;
        }
      }
      void args;
      return asQuery(
        gen(),
        async () => {},
        params.usageModel === undefined
          ? undefined
          : async () => ({ totalTokens: 10, maxTokens: 1000, percentage: 1, model: usageModel }),
        {
          setModel: async () => {},
          supportedModels: params.catalog === null
            ? async () => { throw new Error("no catalog"); }
            : typeof params.catalog === "function"
              ? params.catalog
              : async () => params.catalog ?? catalog,
        },
      );
    });
    const host = new AgentHost(config, {
      onState: (e) => envs.push(e),
      onLog: (e) => logs.push(e),
      warn: (message) => warnings.push(message),
      queryFn,
      now: () => "T",
      ...(params.pin === undefined ? {} : { queryOptions: { model: params.pin } }),
      ...(params.source === undefined ? {} : { modelSource: params.source }),
    });
    const done = host.run();
    const push = (m: SDKMessage): void => { queued.push(m); feed.signal(); };
    const finish = async (): Promise<void> => { feed.signal(); host.close(); await done; };
    const setUsageModel = (m: string): void => { usageModel = m; };
    /** The account catalog replaced the bootstrap one (async after init). */
    const catalogLanded = (): Promise<void> =>
      vi.waitFor(() =>
        expect(host.statusExtSnapshot().models).toEqual(
          expect.arrayContaining([expect.objectContaining({ value: "opus[1m]" })]),
        ),
      );
    return {
      host,
      envs,
      logs,
      warnings,
      initConsumed,
      push,
      finish,
      setUsageModel,
      catalogLanded,
      seenOptions: () => seenOptions,
    };
  }

  it("t1: an init report that differs from an explicit pick is displayed as fallback while effective keeps the pick", async () => {
    const h = liveHost({ pin: "opus[1m]", source: "config", initModel: "claude-opus-4-8" });
    await h.initConsumed.promise;
    await vi.waitFor(() => expect(h.host.statusExtSnapshot().model_source).toBe("fallback"));
    expect(h.host.statusExtSnapshot()).toMatchObject({
      model: "claude-opus-4-8",
      model_source: "fallback",
      effective: { model: "opus[1m]", model_source: "config" },
    });
    expect(h.host.statusSnapshot()).toMatchObject({ model: "claude-opus-4-8", model_source: "fallback" });
    // The verdict was settled by the account catalog landing (the bootstrap
    // one cannot resolve the pick); that alone must announce the change.
    await vi.waitFor(() => expect(h.envs.some((e) => e.ext?.model_source === "fallback")).toBe(true));
    await h.finish();
    expect(effectiveNeverFallback(h.envs)).toBe(true);
  });

  it("t2: the context-usage report is judged the same way as init", async () => {
    const h = liveHost({ pin: "opus[1m]", source: "config", initModel: "claude-opus-5[1m]", usageModel: "claude-opus-4-8" });
    await h.initConsumed.promise;
    await vi.waitFor(() => expect(h.host.statusExtSnapshot().model_source).toBe("fallback"));
    expect(h.host.statusExtSnapshot()).toMatchObject({
      model: "claude-opus-4-8",
      effective: { model: "opus[1m]", model_source: "config" },
    });
    await h.finish();
    expect(effectiveNeverFallback(h.envs)).toBe(true);
  });

  it("t3: a session-scope model_refusal_fallback warns, logs, and emits a one-shot sdk_fallback switch_error naming the pick", async () => {
    const h = liveHost({ pin: "opus[1m]", source: "config", initModel: "claude-opus-5[1m]" });
    await h.initConsumed.promise;
    await h.catalogLanded();
    h.push(refusalFallback());
    await vi.waitFor(() => expect(h.host.statusExtSnapshot().model_source).toBe("fallback"));
    expect(h.warnings.some((w) => w.includes("model refusal fallback") && w.includes("category=cyber"))).toBe(true);
    expect(h.logs.filter((l) => l.payload.kind === "system").map((l) => l.payload.text)).toEqual([
      "モデルが応答を拒否したため claude-opus-5[1m] から claude-opus-4-8 に退避しました [cyber]",
    ]);
    const errEnv = h.envs.find((e) => e.ext?.switch_error !== undefined);
    // requested is the operator's pick in its own spelling, not the SDK's.
    expect(errEnv?.ext?.switch_error).toEqual({
      kind: "model",
      requested: "opus[1m]",
      reason: "sdk_fallback",
      rolled_back_to: "claude-opus-4-8",
    });
    // One-shot notice, persistent display source.
    expect(h.host.statusExtSnapshot()).not.toHaveProperty("switch_error");
    expect(h.host.statusExtSnapshot()).toMatchObject({
      model: "claude-opus-4-8",
      model_source: "fallback",
      effective: { model: "opus[1m]", model_source: "config" },
    });
    await h.finish();
    expect(effectiveNeverFallback(h.envs)).toBe(true);
  });

  it("t4: a local-scope (subagent) fallback is logged only; the session model and effective are untouched", async () => {
    const h = liveHost({ pin: "opus[1m]", source: "config", initModel: "claude-opus-5[1m]" });
    await h.initConsumed.promise;
    await h.catalogLanded();
    const before = h.envs.length;
    h.push(refusalFallback({ scope: "local" }));
    await vi.waitFor(() => expect(h.logs.filter((l) => l.payload.kind === "system")).toHaveLength(1));
    expect(h.logs[0]?.payload.text).toContain("subagent のみ");
    expect(h.host.statusExtSnapshot()).toMatchObject({ model: "opus[1m]", model_source: "config" });
    expect(h.envs.slice(before).some((e) => e.ext?.switch_error !== undefined)).toBe(false);
    await h.finish();
  });

  it("t5: an operator set_model supersedes the fallback and persists as config", async () => {
    const h = liveHost({ pin: "opus[1m]", source: "config", initModel: "claude-opus-4-8" });
    await h.initConsumed.promise;
    await vi.waitFor(() => expect(h.host.statusExtSnapshot().model_source).toBe("fallback"));
    await h.host.setModel("haiku");
    expect(h.host.statusExtSnapshot()).toMatchObject({
      model: "haiku",
      model_source: "config",
      effective: { model: "haiku", model_source: "config" },
    });
    await h.finish();
    expect(effectiveNeverFallback(h.envs)).toBe(true);
  });

  it("t6: without an explicit pick the host follows the engine (source default) and still surfaces the notice", async () => {
    const h = liveHost({ initModel: "claude-opus-5[1m]" });
    await h.initConsumed.promise;
    h.push(refusalFallback());
    await vi.waitFor(() => expect(h.host.statusExtSnapshot().model).toBe("claude-opus-4-8"));
    expect(h.host.statusExtSnapshot()).toMatchObject({
      model: "claude-opus-4-8",
      model_source: "default",
      effective: { model: "claude-opus-4-8", model_source: "default" },
    });
    expect(h.envs.some((e) => (e.ext?.switch_error as { reason?: unknown } | undefined)?.reason === "sdk_fallback")).toBe(true);
    await h.finish();
    expect(effectiveNeverFallback(h.envs)).toBe(true);
  });

  it("t7 (negative control, M1): an alias pick reported back in its resolved spelling is the same model — no fallback, and the pick keeps its own spelling everywhere", async () => {
    const h = liveHost({ pin: "opus[1m]", source: "config", initModel: "claude-opus-5[1m]", usageModel: "claude-opus-5[1m]" });
    await h.initConsumed.promise;
    await h.catalogLanded();
    await vi.waitFor(() => expect(h.host.statusExtSnapshot().context).toBeDefined());
    expect(h.host.statusExtSnapshot()).toMatchObject({
      model: "opus[1m]",
      model_source: "config",
      effective: { model: "opus[1m]", model_source: "config" },
    });
    expect(h.host.statusSnapshot()).toMatchObject({ model: "opus[1m]", model_source: "config" });
    await h.finish();
    expect(h.envs.some((e) => e.ext?.model_source === "fallback")).toBe(false);
    expect(h.envs.some((e) => e.ext?.model === "claude-opus-5[1m]")).toBe(false);
    expect(h.envs.some((e) => (e.ext?.effective as { model?: unknown } | undefined)?.model === "claude-opus-5[1m]")).toBe(false);
  });

  it("SDK 0.3.289 catalog fixture is measured bytes and distinguishes aliases structurally", () => {
    expect(
      createHash("sha256").update(sdk0289ModelInfoBytes).digest("hex"),
    ).toBe("ed8f7da0435dd156ad2d9859d17c40bb4b92a9a25aac8e8f4fd92d94d9cce46d");
    expect(sdk0289ModelInfo).toHaveLength(12);
    expect(sdk0289ModelInfo.some((model) => model.value === "opus[1m]")).toBe(
      false,
    );
    const opus = sdk0289ModelInfo.find((model) => model.value === "opus");
    expect(opus).toMatchObject({
      value: "opus",
      resolvedModel: "claude-opus-5-5",
      supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    });
    expect(opus?.value).not.toBe(opus?.resolvedModel);
    const canonical = sdk0289ModelInfo.find(
      (model) => model.value === "claude-opus-5",
    );
    expect(canonical?.value).toBe(canonical?.resolvedModel);
    // 0.3.289 lists Fable 5.1 under the alias `fable`; 0.3.284 used the
    // canonical id as the row value.
    expect(sdk0289ModelInfo.find((model) => model.value === "fable")).toMatchObject({
      resolvedModel: "claude-fable-5-1",
    });
    expect(sdk0289ModelInfo.some((model) => model.value === "claude-fable-5-1")).toBe(false);
  });

  it("SDK 0.3.284 offline static catalog fixture preserves its exact opus[1m] row", () => {
    // Extracted from the real SDK 0.3.284 initialization response when the
    // catalog endpoint was unreachable. Raw source and hash:
    // tmp/reviews/issue-427/momo-recapture-r2.md.
    expect(
      createHash("sha256")
        .update(sdk0284OfflineFallbackModelInfoBytes)
        .digest("hex"),
    ).toBe("e6417b97c604aa5d81a66664519b21941691ee2ceedded7c9bf11c4ceaa4f718");
    expect(sdk0284OfflineFallbackModelInfo).toHaveLength(6);
    expect(sdk0284OfflineFallbackModelInfo).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: "opus[1m]",
          resolvedModel: "claude-opus-5-5[1m]",
        }),
      ]),
    );
    expect(
      sdk0284OfflineFallbackModelInfo.some((model) => model.value === "opus"),
    ).toBe(false);
  });

  it("SDK 0.3.284 accepts an opus[1m] pin through the offline catalog's exact row", async () => {
    // The static six-row catalog has an exact opus[1m] row and no base opus
    // alias, so this pins the host's exact-row membership path.
    const h = liveHost({
      pin: "opus[1m]",
      source: "config",
      initModel: "claude-opus-5-5[1m]",
      catalog: sdk0284OfflineFallbackModelInfo,
    });
    await h.initConsumed.promise;
    await h.catalogLanded();
    expect(h.seenOptions()?.model).toBe("opus[1m]");
    expect(h.host.statusExtSnapshot()).toMatchObject({
      model: "opus[1m]",
      model_source: "config",
      effective: { model: "opus[1m]", model_source: "config" },
    });
    expect(h.host.statusExtSnapshot()).not.toHaveProperty("switch_error");
    expect(h.envs.some((env) => env.ext?.model_source === "fallback")).toBe(
      false,
    );
    await h.finish();
  });

  it("uses the measured base alias effort domain for a suffixed model pick", async () => {
    const startupCatalog = sdk0289ModelInfo.map((model) => ({
      value: model.value,
      display_name: model.displayName,
      description: model.description,
      ...(model.supportedEffortLevels === undefined
        ? {}
        : { effort_levels: [...model.supportedEffortLevels] }),
      ...(model.resolvedModel === undefined
        ? {}
        : { resolved_model: model.resolvedModel }),
    }));
    const host = new AgentHost(
      { ...config, claude_engine_catalog: startupCatalog },
      {
        onState: () => {},
        modelSource: "config",
        effortSource: "config",
        queryOptions: { model: "opus", effort: "max" },
      },
    );

    await expect(host.setModel("opus[1m]")).resolves.toBeUndefined();
    expect(host.statusSnapshot()).toMatchObject({
      model: "opus[1m]",
      model_source: "config",
      effort: "max",
      effort_source: "config",
    });
    expect(host.statusExtSnapshot().session_capabilities).toMatchObject({
      supports_effort_switch: true,
    });
  });

  it("SDK 0.3.289 keeps an opus[1m] persisted pin and compares the measured suffixed reports", async () => {
    // Captured from an SDK 0.3.289 query's init.models with Options.model
    // set to opus[1m]. Fixture SHA-256 is pinned above; no catalog row was
    // synthesized. The model spelling in init and context usage was observed
    // separately from the real CLI through a loopback-only API stub.
    const h = liveHost({
      pin: "opus[1m]",
      source: "config",
      initModel: "claude-opus-5-5[1m]",
      usageModel: "claude-opus-5-5[1m]",
      catalog: sdk0289ModelInfo,
    });
    await h.initConsumed.promise;
    await vi.waitFor(() =>
      expect(h.host.statusExtSnapshot().models).toHaveLength(12),
    );
    await vi.waitFor(() =>
      expect(h.host.statusExtSnapshot().context).toBeDefined(),
    );
    expect(h.seenOptions()?.model).toBe("opus[1m]");
    expect(h.host.statusExtSnapshot()).toMatchObject({
      model: "opus[1m]",
      model_source: "config",
      effective: { model: "opus[1m]", model_source: "config" },
      session_capabilities: { supports_effort_switch: true },
    });
    expect(h.host.statusExtSnapshot()).not.toHaveProperty("switch_error");
    expect(h.envs.some((env) => env.ext?.model_source === "fallback")).toBe(
      false,
    );
    await h.finish();
  });

  it("SDK 0.3.289 keeps a persisted claude-fable-5-1 pin through the fable alias row", async () => {
    // 0.3.289 lists Fable 5.1 as value "fable"; the canonical pin matches that
    // row's resolvedModel, not an exact value, and must not fall to "default".
    const h = liveHost({
      pin: "claude-fable-5-1",
      source: "config",
      initModel: "claude-fable-5-1",
      usageModel: "claude-fable-5-1",
      catalog: sdk0289ModelInfo,
    });
    await h.initConsumed.promise;
    await vi.waitFor(() =>
      expect(h.host.statusExtSnapshot().models).toHaveLength(12),
    );
    expect(h.seenOptions()?.model).toBe("claude-fable-5-1");
    expect(h.host.statusExtSnapshot()).toMatchObject({
      model: "claude-fable-5-1",
      model_source: "config",
      effective: { model: "claude-fable-5-1", model_source: "config" },
      session_capabilities: { supports_effort_switch: true },
    });
    expect(h.host.statusExtSnapshot()).not.toHaveProperty("switch_error");
    await h.finish();
  });

  it("SDK 0.3.289 still reports a refusal fallback for an opus[1m] pin", async () => {
    const h = liveHost({
      pin: "opus[1m]",
      source: "config",
      initModel: "claude-opus-5-5[1m]",
      catalog: sdk0289ModelInfo,
    });
    await h.initConsumed.promise;
    await vi.waitFor(() =>
      expect(h.host.statusExtSnapshot().models).toHaveLength(12),
    );
    h.push(
      refusalFallback({
        original_model: "claude-opus-5-5[1m]",
        fallback_model: "claude-opus-4-8",
      }),
    );
    await vi.waitFor(() =>
      expect(h.host.statusExtSnapshot().model_source).toBe("fallback"),
    );
    expect(h.host.statusExtSnapshot()).toMatchObject({
      model: "claude-opus-4-8",
      model_source: "fallback",
      effective: { model: "opus[1m]", model_source: "config" },
    });
    await h.finish();
  });

  it("does not treat an unsuffixed 5.5 report as an opus[1m] match", async () => {
    const h = liveHost({
      pin: "opus[1m]",
      source: "config",
      initModel: "claude-opus-5-5",
      usageModel: "claude-opus-5-5",
      catalog: sdk0289ModelInfo,
    });
    await h.initConsumed.promise;
    await vi.waitFor(() =>
      expect(h.host.statusExtSnapshot().models).toHaveLength(12),
    );
    await vi.waitFor(() =>
      expect(h.host.statusExtSnapshot().model_source).toBe("fallback"),
    );
    expect(h.host.statusExtSnapshot()).toMatchObject({
      model: "claude-opus-5-5",
      effective: { model: "opus[1m]", model_source: "config" },
    });
    await h.finish();
  });

  it("keeps an unqualified Opus 4.8 report different from an opus[1m] pin", async () => {
    const h = liveHost({
      pin: "opus[1m]",
      source: "config",
      initModel: "claude-opus-4-8",
      usageModel: "claude-opus-4-8",
      catalog: sdk0289ModelInfo,
    });
    await h.initConsumed.promise;
    await vi.waitFor(() =>
      expect(h.host.statusExtSnapshot().models).toHaveLength(12),
    );
    await vi.waitFor(() =>
      expect(h.host.statusExtSnapshot().model_source).toBe("fallback"),
    );
    expect(h.host.statusExtSnapshot()).toMatchObject({
      model: "claude-opus-4-8",
      effective: { model: "opus[1m]", model_source: "config" },
    });
    await h.finish();
  });

  it("keeps a different suffixed Opus report different from an opus[1m] pin", async () => {
    const h = liveHost({
      pin: "opus[1m]",
      source: "config",
      initModel: "claude-opus-4-8[1m]",
      usageModel: "claude-opus-4-8[1m]",
      catalog: sdk0289ModelInfo,
    });
    await h.initConsumed.promise;
    await vi.waitFor(() =>
      expect(h.host.statusExtSnapshot().models).toHaveLength(12),
    );
    await vi.waitFor(() =>
      expect(h.host.statusExtSnapshot().model_source).toBe("fallback"),
    );
    expect(h.host.statusExtSnapshot()).toMatchObject({
      model: "claude-opus-4-8[1m]",
      effective: { model: "opus[1m]", model_source: "config" },
    });
    await h.finish();
  });

  it("the suffixed canonical pin and uppercase suffix do not match the base alias", async () => {
    for (const pin of ["claude-opus-5[1m]", "opus[1M]"]) {
      const h = liveHost({
        pin,
        source: "config",
        initModel: "claude-opus-5-5[1m]",
        catalog: sdk0289ModelInfo,
      });
      await h.initConsumed.promise;
      await vi.waitFor(() =>
        expect(h.host.statusExtSnapshot().models).toHaveLength(12),
      );
      expect(h.host.statusExtSnapshot()).toMatchObject({
        model: "default",
        model_source: "default",
      });
      expect(
        h.envs.find((env) => env.ext?.switch_error !== undefined)?.ext
          .switch_error,
      ).toMatchObject({
        requested: pin,
        reason: "persist_alias_unknown",
        rolled_back_to: "default",
      });
      await h.finish();
    }
  });

  it("t9: with no usable catalog a differing report is held as undecided — the pick is kept and nothing is called a fallback", async () => {
    const h = liveHost({ pin: "opus[1m]", source: "config", initModel: "claude-opus-5[1m]", catalog: null });
    await h.initConsumed.promise;
    h.push(assistant([{ type: "text", text: "hi" }]));
    await vi.waitFor(() => expect(h.envs.some((e) => e.state === "thinking")).toBe(true));
    expect(h.host.statusExtSnapshot()).toMatchObject({ model: "opus[1m]", model_source: "config" });
    await h.finish();
    expect(h.envs.some((e) => e.ext?.model_source === "fallback")).toBe(false);
  });

  it("t10 (M2): a context-usage reading that only moves the model still emits state with the same token figures", async () => {
    const h = liveHost({ pin: "opus[1m]", source: "config", initModel: "claude-opus-5[1m]", usageModel: "claude-opus-5[1m]" });
    await h.initConsumed.promise;
    await h.catalogLanded();
    await vi.waitFor(() => expect(h.host.statusExtSnapshot().context).toBeDefined());
    expect(h.envs.some((e) => e.ext?.model_source === "fallback")).toBe(false);
    // Same tokens, different model: the result-time refresh is the only
    // trigger, and the idle transition it follows precedes the reading.
    h.setUsageModel("claude-opus-4-8");
    h.push(result("success", { result: "ok" }));
    await vi.waitFor(() =>
      expect(h.envs.some((e) => e.ext?.model_source === "fallback" && e.ext?.model === "claude-opus-4-8")).toBe(true),
    );
    expect(h.host.statusExtSnapshot()).toMatchObject({
      context: { used_tokens: 10, max_tokens: 1000, used_percentage: 1 },
      effective: { model: "opus[1m]", model_source: "config" },
    });
    await h.finish();
    expect(effectiveNeverFallback(h.envs)).toBe(true);
  });

  it("t11 (M3): a catalog that lands after a session fallback judges the fallback, not the report before it", async () => {
    const gate = deferred<unknown[]>();
    const h = liveHost({ pin: "opus[1m]", source: "config", initModel: "claude-opus-5[1m]", catalog: () => gate.promise });
    await h.initConsumed.promise;
    // Bootstrap catalog cannot resolve the pick: the init report is held.
    expect(h.host.statusExtSnapshot()).toMatchObject({ model: "opus[1m]", model_source: "config" });
    h.push(refusalFallback());
    await vi.waitFor(() => expect(h.host.statusExtSnapshot().model_source).toBe("fallback"));
    gate.resolve(catalog);
    await h.catalogLanded();
    h.push(assistant([{ type: "text", text: "hi" }]));
    await vi.waitFor(() => expect(h.envs.some((e) => e.state === "thinking")).toBe(true));
    expect(h.host.statusExtSnapshot()).toMatchObject({
      model: "claude-opus-4-8",
      model_source: "fallback",
      effective: { model: "opus[1m]", model_source: "config" },
    });
    expect(h.envs.at(-1)?.ext).toMatchObject({ model: "claude-opus-4-8", model_source: "fallback" });
    await h.finish();
    expect(effectiveNeverFallback(h.envs)).toBe(true);
  });

  it("model_refusal_no_fallback is surfaced on stderr and in the transcript without touching the model", async () => {
    const h = liveHost({ pin: "opus[1m]", source: "config", initModel: "claude-opus-5[1m]" });
    await h.initConsumed.promise;
    await h.catalogLanded();
    h.push(msg({ type: "system", subtype: "model_refusal_no_fallback", original_model: "claude-opus-5[1m]", api_refusal_category: "bio", content: "refused", uuid: "u-2", session_id: "s-1" }));
    await vi.waitFor(() => expect(h.logs.filter((l) => l.payload.kind === "system")).toHaveLength(1));
    expect(h.logs[0]?.payload.text).toBe("モデルが応答を拒否し、退避せずに turn が終了しました [bio]");
    expect(h.warnings.some((w) => w.includes("without fallback") && w.includes("category=bio"))).toBe(true);
    expect(h.host.statusExtSnapshot()).toMatchObject({ model: "opus[1m]", model_source: "config" });
    await h.finish();
    expect(h.envs.some((e) => e.ext?.model_source === "fallback")).toBe(false);
  });
});

describe("close()'s abort-error swallowing scope (issue #391)", () => {
  // Negative control for run()'s catch guard (host.ts): close() aborts
  // #abort, but a real SDK/transport fault that is NOT the SDK's own
  // AbortError must still propagate even though #closed is already true by
  // the time it arrives -- otherwise a genuine crash would be silently
  // reported as a clean shutdown (disconnectReason would stay "stop").
  it("propagates a genuine SDK fault raised after close(), not just an AbortError", async () => {
    let inputConsumed!: () => void;
    const consumed = new Promise<void>((resolve) => {
      inputConsumed = resolve;
    });
    let releaseFault!: () => void;
    const faultReleased = new Promise<void>((resolve) => {
      releaseFault = resolve;
    });
    const host = new AgentHost(config, {
      onState: () => {},
      queryFn: (args) => {
        async function* frames(): AsyncGenerator<SDKMessage, void> {
          const input = (args.prompt as AsyncIterable<SDKUserMessage>)[
            Symbol.asyncIterator
          ]();
          await input.next();
          inputConsumed();
          await faultReleased;
          throw new Error("transport exploded");
        }
        return Object.assign(frames(), {
          interrupt: async () => {},
        }) as unknown as Query;
      },
    });
    const running = host.run("hi");
    await consumed;
    // close() sets #closed=true and aborts #abort -- exactly the state the
    // guard must NOT treat as sufficient on its own to swallow an error.
    host.close();
    releaseFault();
    await expect(running).rejects.toThrow("transport exploded");
  });
});

it.each([false, true])("binds permission-before-assistant observation to the same native tool ID (cancel=%s)", async cancel => {
  const decided = deferred(); const permission = deferred<{ allow: boolean }>(); let verdict: string | undefined; let entered = false;
  const host = new AgentHost(config, {
    onState: () => {},
    queryOptions: { mcpServers: { kaoiro: { type: "sdk", name: "kaoiro", instance: {} } } as never },
    decidePermission: () => { entered = true; decided.resolve(); return permission.promise; },
    queryFn: makeQueryFn(args => asQuery((async function* () {
      await args.prompt[Symbol.asyncIterator]().next();
      const signal = new AbortController().signal;
      await args.options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({ hook_event_name: "UserPromptSubmit", prompt: "input", prompt_id: "prompt-early", session_id: "session-early" } as never, undefined, { signal });
      await args.options.hooks!.PreToolUse!.at(-1)!.hooks[0]!({ hook_event_name: "PreToolUse", prompt_id: "prompt-early", session_id: "session-early", tool_name: INTER_AGENT_TOOL_FQN, tool_use_id: "early-native-call" } as never, "early-native-call", { signal });
      const check = args.options.canUseTool!(INTER_AGENT_TOOL_FQN, { to: "peer", body: "reply" }, { toolUseID: "early-native-call", signal: new AbortController().signal } as never);
      expect(entered).toBe(false);
      yield assistant([{ type: "tool_use", id: "early-native-call", name: INTER_AGENT_TOOL_FQN, input: {} }]);
      verdict = (await check)?.behavior;
      yield result("success", { result: "finished" });
    })())),
  });
  const run = host.run("input");
  try {
    await decided.promise;
    if (cancel) await host.interrupt();
    permission.resolve({ allow: true }); await run;
    expect(verdict).toBe(cancel ? "deny" : "allow");
  } finally { permission.resolve({ allow: false }); host.close(); await run; }
});

function legacyDeliveryPolicy(): DeliveryPolicyController {
  const controller = new DeliveryPolicyController();
  const join = controller.beginJoin();
  controller.acceptJoin({}, join);
  return controller;
}

describe("AgentHost phase-2 pushed input receipts", () => {
  const policyHost = (deliveryPolicy?: DeliveryPolicyController) => {
    const ready = deferred(), release = deferred(), afterReceipt = deferred(), finishReceipt = deferred();
    const texts: string[] = [], decisions: string[] = [];
    const host = new AgentHost(config, {
      onState: () => {}, ...(deliveryPolicy === undefined ? {} : { deliveryPolicy }),
      onPushedInputDecision: decision => decisions.push(decision.kind),
      queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
        const input = prompt[Symbol.asyncIterator]();
        const signal = { signal: new AbortController().signal };
        const hook = async (promptId: string, text: string) => {
          await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
            hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: promptId, prompt: text,
          } as never, undefined, signal);
        };
        await input.next(); await hook("root", "BASE");
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        ready.resolve(); await release.promise;
        if (host.hasPendingPushedReceipt()) {
          const pushed = (await input.next()).value!;
          const text = pushed.message.content as string;
          texts.push(text); await hook("root", text);
          afterReceipt.resolve(); await finishReceipt.promise;
        }
        yield result("success", { result: "BASE done" });
        const root = (await input.next()).value!;
        texts.push(root.message.content as string); await hook("next-root", root.message.content as string);
        yield result("success", { result: "ROOT done" });
      })())),
    });
    const run = host.run("BASE");
    return { host, ready: ready.promise, release: release.resolve, afterReceipt: afterReceipt.promise, finishReceipt: finishReceipt.resolve, texts, decisions, run };
  };

  it.each(["fold", "cut"] as const)("fences %s after formatting and preserves exactly one root without receipt or quota", async kind => {
    const controller = new DeliveryPolicyController(), join = controller.beginJoin();
    controller.acceptJoin({ delivery_policy: "v1" }, join);
    controller.apply({ revision: 1, policy: "on" }, join);
    const f = policyHost(controller);
    try {
      await f.ready;
      const accepted = f.host.pushLiveInput({ kind, text: id => {
        controller.apply({ revision: 2, policy: "off" }, join);
        return `fold_id: ${id}\nOFF INPUT`;
      }, envelopes: [], conversationIds: [], operatorInput: true });
      expect(accepted).toEqual({ kind: "declined", reason: "local_policy_disabled" });
      expect(f.host.hasPendingPushedReceipt()).toBe(false);
      expect(f.host.canFoldLiveInput()).toBe(true);
      await f.host.send("OFF INPUT");
      controller.apply({ revision: 3, policy: "on" }, join);
      f.release(); await f.run;
      expect(f.texts).toEqual(["OFF INPUT"]);
      expect(f.decisions).toEqual([]);
    } finally { f.release(); f.finishReceipt(); f.host.close(); await f.run; }
  });

  it("preserves pre-off accepted receipt through post-ack SDK pull, while post-ack acceptance produces one root", async () => {
    const controller = new DeliveryPolicyController(), join = controller.beginJoin();
    controller.acceptJoin({ delivery_policy: "v1" }, join);
    controller.apply({ revision: 1, policy: "on" }, join);
    const f = policyHost(controller);
    try {
      await f.ready;
      expect(f.host.pushLiveInput({ kind: "fold", text: id => `fold_id: ${id}\nBEFORE`, envelopes: [], conversationIds: [] }))
        .toEqual({ kind: "pushed", policyRevision: 1 });
      const off = controller.apply({ revision: 2, policy: "off" }, join);
      expect(controller.isCurrentAck(off.ack!)).toBe(true);
      expect(f.host.hasPendingPushedReceipt()).toBe(true);
      f.release(); await f.afterReceipt;
      expect(f.decisions).toEqual(["fold"]);
      expect(f.host.canFoldLiveInput()).toBe(true);
      expect(f.host.pushLiveInput({ kind: "fold", text: id => `fold_id: ${id}\nAFTER`, envelopes: [], conversationIds: [] }))
        .toEqual({ kind: "declined", reason: "local_policy_disabled" });
      expect(f.host.hasPendingPushedReceipt()).toBe(false);
      await f.host.send("AFTER"); f.finishReceipt();
      await f.run;
      expect(f.texts[0]).toContain("BEFORE");
      expect(f.texts[1]).toBe("AFTER");
      expect(f.texts).toHaveLength(2);
      expect(f.decisions).toEqual(["fold"]);
    } finally { f.release(); f.finishReceipt(); f.host.close(); await f.run; }
  });

  it("omitting host policy wiring remains fenced at real acceptance", async () => {
    const f = policyHost();
    try {
      await f.ready;
      expect(f.host.pushLiveInput({ kind: "fold", text: id => `fold_id: ${id}`, envelopes: [], conversationIds: [] }))
        .toEqual({ kind: "declined", reason: "local_policy_disabled" });
      await f.host.send("ROOT"); f.release(); await f.run;
      expect(f.texts).toEqual(["ROOT"]);
    } finally { f.release(); f.finishReceipt(); f.host.close(); await f.run; }
  });

  it("binds a claimed cut to the original live Query and owner", async () => {
    const makeLive = () => {
      const ready = deferred();
      const release = deferred();
      const host = new AgentHost(config, {
        onState: () => {}, deliveryPolicy: legacyDeliveryPolicy(),
        queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
          await prompt[Symbol.asyncIterator]().next();
          await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
            hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "root", prompt: "T",
          } as never, undefined, { signal: new AbortController().signal });
          yield msg({ type: "system", subtype: "init", session_id: "s" });
          ready.resolve();
          await release.promise;
          yield result("success", { result: "done" });
        })())),
      });
      return { host, ready, release };
    };
    const first = makeLive();
    const second = makeLive();
    await first.host.send("T", undefined, [], "same-owner");
    await second.host.send("T", undefined, [], "same-owner");
    const firstRun = first.host.run();
    const secondRun = second.host.run();
    try {
      await Promise.all([first.ready.promise, second.ready.promise]);
      expect(first.host.captureLiveInputContext("different-owner")).toBeNull();
      const context = first.host.captureLiveInputContext("same-owner");
      expect(context).not.toBeNull();
      expect(first.host.matchesLiveInputContext("same-owner", context!)).toBe(true);
      expect(second.host.matchesLiveInputContext("same-owner", context!)).toBe(false);
      first.release.resolve();
      await firstRun;
      expect(first.host.matchesLiveInputContext("same-owner", context!)).toBe(false);
    } finally {
      first.release.resolve(); second.release.resolve();
      first.host.close(); second.host.close();
      await Promise.all([firstRun, secondRun]);
    }
  });

  it("classifies a root with two work links as mixed before any yield claim", async () => {
    const ready = deferred();
    const release = deferred();
    const host = new AgentHost(config, {
      onState: () => {}, deliveryPolicy: legacyDeliveryPolicy(),
      queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
        const input = prompt[Symbol.asyncIterator]();
        await input.next();
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "root", prompt: "T",
        } as never, undefined, { signal: new AbortController().signal });
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        ready.resolve();
        await release.promise;
        yield result("success", { result: "done" });
      })())),
    });
    const running = host.run();
    try {
      const envelopes = ["W1", "W2"].map(work_id => ({ payload: { work: { work_id } } }) as unknown as Envelope);
      await host.send("T", undefined, [], undefined, { source: "peer", envelopes });
      await ready.promise;
      expect(host.yieldEligibility("W1")).toBe("mixed_turn");
    } finally { release.resolve(); host.close(); await running; }
  });

  it.each(["other work", "operator"] as const)("revokes yield eligibility when %s folds during claim", async source => {
    const ready = deferred();
    const releaseHook = deferred();
    const states: Envelope[] = [];
    const workEnvelope = (workId: string) => ({ payload: { work: { work_id: workId } } }) as unknown as Envelope;
    const work = workEnvelope("W1");
    const other = workEnvelope("W2");
    const host = new AgentHost(config, {
      onState: e => states.push(e), deliveryPolicy: legacyDeliveryPolicy(),
      queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
        const input = prompt[Symbol.asyncIterator]();
        const signal = { signal: new AbortController().signal };
        await input.next();
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "root", prompt: "T",
        } as never, undefined, signal);
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        ready.resolve();
        const pushed = (await input.next()).value!;
        await releaseHook.promise;
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "root", prompt: pushed.message.content as string,
        } as never, undefined, signal);
        yield result("success", { result: "done", result_index: 0, session_id: "s" });
      })())),
    });
    const running = host.run();
    try {
      await host.send("T", undefined, ["work-owner"], undefined, { source: "peer", envelopes: [work] });
      await ready.promise;
      expect(host.yieldEligibility("W1")).toBe(null);
      expect(host.pushLiveInput({ kind: "fold", text: id => `fold_id: ${id}`, envelopes: source === "other work" ? [other] : [],
        conversationIds: [], operatorInput: source === "operator" })).toMatchObject({ kind: "pushed" });
      expect(host.yieldEligibility("W1")).toBe("mixed_turn");
      const wait = host.waitForPushedReceipt(host.activeInterAgentTurnToken()!, 500);
      releaseHook.resolve();
      expect(await wait).toBe(true);
      expect(host.yieldEligibility("W1")).toBe("mixed_turn");
      await running;
      const end = states.find(e => e.state === "waiting_input");
      expect(end?.state).toBe("waiting_input");
      expect(end?.ext.turn_origin).toBe(source === "operator" ? undefined : "peer");
    } finally { releaseHook.resolve(); host.close(); await running; }
  });

  it.each(["owner retired", "receipt wait timeout"] as const)("ends a granted-claim receipt wait when %s", async scenario => {
    const ready = deferred();
    const pushedSeen = deferred();
    const releaseHook = deferred();
    const states: Envelope[] = [];
    const host = new AgentHost(config, {
      onState: e => states.push(e), deliveryPolicy: legacyDeliveryPolicy(),
      queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
        const input = prompt[Symbol.asyncIterator]();
        const signal = { signal: new AbortController().signal };
        await input.next();
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1", prompt: "T",
        } as never, undefined, signal);
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        ready.resolve();
        const pushed = (await input.next()).value!;
        pushedSeen.resolve();
        if (scenario === "owner retired") {
          yield result("success", {
            result: "T done", session_id: "s", result_index: 0,
          });
          await releaseHook.promise;
        }
        else {
          await releaseHook.promise;
          await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
            hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1", prompt: pushed.message.content as string,
          } as never, undefined, signal);
          yield result("success", { result: "T done" });
        }
      })())),
    });
    const running = host.run();
    try {
      await host.send("T", undefined, ["peer-cid"], "peer", { source: "peer" });
      await ready.promise;
      const token = host.activeInterAgentTurnToken()!;
      expect(host.pushLiveInput({ kind: "fold", text: id => `fold_id: ${id}`, envelopes: [], conversationIds: [] })).toMatchObject({ kind: "pushed" });
      const waited = host.waitForPushedReceipt(token, scenario === "owner retired" ? 500 : 5);
      await pushedSeen.promise;
      if (scenario === "owner retired") {
        expect(await Promise.race([waited, new Promise(resolve => setTimeout(() => resolve("late"), 50))])).toBe(false);
        const end = states.find(e => e.state === "waiting_input");
        expect(end?.state).toBe("waiting_input");
        expect(end?.ext.turn_origin).toBeUndefined();
      } else expect(await waited).toBe(false);
      releaseHook.resolve();
      host.close();
      await running;
    } finally { releaseHook.resolve(); host.close(); await running; }
  });

  it.each([
    [undefined, ["operator", "urgent-1", "urgent-2", "ordinary", "urgent-3"]],
    [1, ["operator", "urgent-1", "ordinary", "urgent-2", "urgent-3"]],
  ] as const)("serves ordinary peer input within the configured overtake limit (%s)", async (limit, expected) => {
    const order: string[] = [];
    const host = new AgentHost({ ...config, ...(limit === undefined ? {} : { urgent_overtake_limit: limit }) }, {
      onState: () => {}, deliveryPolicy: legacyDeliveryPolicy(),
      phase2RootScheduling: () => true,
      queryFn: makeQueryFn(({ prompt }) => asQuery((async function* () {
        const input = prompt[Symbol.asyncIterator]();
        for (let index = 0; index < 5; index += 1) {
          order.push((await input.next()).value!.message.content as string);
          yield result("success", { result: `turn ${index}` });
        }
      })())),
    });
    await host.send("urgent-1", undefined, [], undefined, { source: "peer", urgent: true });
    await host.send("operator", undefined, [], undefined, { source: "operator" });
    await host.send("urgent-2", undefined, [], undefined, { source: "peer", urgent: true });
    await host.send("urgent-3", undefined, [], undefined, { source: "peer", urgent: true });
    await host.send("ordinary", undefined, [], undefined, { source: "peer", urgent: false });
    try {
      await host.run();
      expect(order).toEqual(expected);
    } finally { host.close(); }
  });
  it("does not charge an operator receipt-created root against peer overtakes", async () => {
    const ready = deferred();
    let canOvertake: boolean | undefined;
    const host = new AgentHost(config, {
      onState: () => {}, deliveryPolicy: legacyDeliveryPolicy(),
      phase2RootScheduling: () => true,
      queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
        const input = prompt[Symbol.asyncIterator]();
        const signal = { signal: new AbortController().signal };
        await input.next();
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1", prompt: "T",
        } as never, undefined, signal);
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        ready.resolve();
        const pushed = (await input.next()).value!;
        yield result("success", { result: "T done" });
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p2", prompt: pushed.message.content as string,
        } as never, undefined, signal);
        canOvertake = host.canReserveYieldOvertake();
        yield result("success", { result: "operator done" });
        await input.next();
        yield result("success", { result: "R done" });
      })())),
    });
    const running = host.run();
    try {
      await host.send("T", undefined, [], undefined, { source: "peer", urgent: true });
      await ready.promise;
      expect(host.pushLiveInput({ kind: "fold", text: id => `fold_id: ${id}\noperator`, envelopes: [], conversationIds: [], operatorInput: true })).toMatchObject({ kind: "pushed" });
      await host.send("R", undefined, [], undefined, { source: "peer" });
      await running;
      expect(canOvertake).toBe(true);
    } finally { host.close(); await running; }
  });
  it("uses the configured peer overtake limit for a claimed-cut reservation", async () => {
    const ready = deferred();
    const release = deferred();
    const host = new AgentHost({ ...config, urgent_overtake_limit: 1 }, {
      onState: () => {}, deliveryPolicy: legacyDeliveryPolicy(),
      queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
        const input = prompt[Symbol.asyncIterator]();
        await input.next();
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1", prompt: "urgent",
        } as never, undefined, { signal: new AbortController().signal });
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        ready.resolve();
        await release.promise;
        yield result("success", { result: "done" });
        await input.next();
        yield result("success", { result: "ordinary done" });
      })())),
    });
    await host.send("urgent", undefined, [], undefined, { source: "peer", urgent: true });
    await host.send("ordinary", undefined, [], undefined, { source: "peer" });
    const running = host.run();
    try {
      await ready.promise;
      expect(host.canReserveYieldOvertake()).toBe(false);
    } finally { release.resolve(); host.close(); await running; }
  });
  it.each(["flag off", "legacy echo"] as const)("keeps mixed roots in arrival order without negotiated scheduling (%s)", async mode => {
    const order: string[] = [];
    const host = new AgentHost(config, {
      onState: () => {}, deliveryPolicy: legacyDeliveryPolicy(),
      ...(mode === "legacy echo" ? { phase2RootScheduling: () => false } : {}),
      queryFn: makeQueryFn(({ prompt }) => asQuery((async function* () {
        const input = prompt[Symbol.asyncIterator]();
        for (let index = 0; index < 3; index += 1) {
          order.push((await input.next()).value!.message.content as string);
          yield result("success", { result: "done" });
        }
      })())),
    });
    await host.send("peer", undefined, [], undefined, { source: "peer", urgent: true });
    await host.send("synthetic");
    await host.send("operator", undefined, [], undefined, { source: "operator" });
    try { await host.run(); expect(order).toEqual(["peer", "synthetic", "operator"]); }
    finally { host.close(); }
  });
  it("charges voided fold receipts against the three-slot turn budget", async () => {
    const ready = deferred();
    const releaseResult = deferred();
    const decisions: string[] = [];
    const host = new AgentHost(config, {
      onState: () => {}, deliveryPolicy: legacyDeliveryPolicy(),
      onPushedInputDecision: decision => decisions.push(`${decision.kind}:${decision.reason}`),
      queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
        const input = prompt[Symbol.asyncIterator]();
        const signal = { signal: new AbortController().signal };
        await input.next();
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "root", prompt: "T",
        } as never, undefined, signal);
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        ready.resolve();
        for (let index = 0; index < 3; index += 1) {
          const pushed = (await input.next()).value!;
          await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
            hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "root",
            prompt: `${pushed.message.content as string} changed`,
          } as never, undefined, signal);
        }
        await releaseResult.promise;
        yield result("success", { result: "done" });
      })())),
    });
    const running = host.run();
    try {
      await host.send("T");
      await ready.promise;
      for (let index = 0; index < 3; index += 1) {
        await vi.waitFor(() => expect(host.canFoldLiveInput()).toBe(true));
        expect(host.pushLiveInput({ kind: "fold", text: id => `fold_id: ${id}`, envelopes: [], conversationIds: [] })).toMatchObject({ kind: "pushed" });
        await vi.waitFor(() => expect(decisions).toHaveLength(index + 1));
      }
      expect(host.canFoldLiveInput()).toBe(false);
      expect(host.pushLiveInput({ kind: "fold", text: id => `fold_id: ${id}`, envelopes: [], conversationIds: [] })).toMatchObject({ kind: "declined" });
      releaseResult.resolve();
      await running;
      expect(decisions).toEqual(Array(3).fill("unknown:digest_mismatch"));
    } finally { releaseResult.resolve(); host.close(); await running; }
  });
  it("uses the configured one-fold turn budget before and after a voided receipt", async () => {
    const ready = deferred();
    const decision = deferred();
    const release = deferred();
    const host = new AgentHost({ ...config, folds_per_turn: 1 }, {
      onState: () => {}, deliveryPolicy: legacyDeliveryPolicy(),
      onPushedInputDecision: () => decision.resolve(),
      queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
        const input = prompt[Symbol.asyncIterator]();
        const signal = { signal: new AbortController().signal };
        await input.next();
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1", prompt: "T",
        } as never, undefined, signal);
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        ready.resolve();
        const pushed = (await input.next()).value!;
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1", prompt: `${pushed.message.content as string} changed`,
        } as never, undefined, signal);
        await release.promise;
        yield result("success", { result: "done" });
      })())),
    });
    const running = host.run();
    try {
      await host.send("T");
      await ready.promise;
      expect(host.pushLiveInput({ kind: "fold", text: id => `fold_id: ${id}`, envelopes: [], conversationIds: [] })).toMatchObject({ kind: "pushed" });
      await decision.promise;
      expect(host.canFoldLiveInput()).toBe(false);
      expect(host.pushLiveInput({ kind: "fold", text: id => `fold_id: ${id}`, envelopes: [], conversationIds: [] })).toMatchObject({ kind: "declined" });
      release.resolve();
      await running;
    } finally { release.resolve(); host.close(); await running; }
  });
  it("bounds pushed UTF-8 text and message count before writing or reserving a fold", async () => {
    const ready = deferred();
    const host = new AgentHost(config, {
      onState: () => {}, deliveryPolicy: legacyDeliveryPolicy(),
      queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
        const input = prompt[Symbol.asyncIterator]();
        const signal = { signal: new AbortController().signal };
        await input.next();
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1", prompt: "T",
        } as never, undefined, signal);
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        ready.resolve();
        const pushed = (await input.next()).value!;
        expect(Buffer.byteLength(pushed.message.content as string, "utf8")).toBe(16_384);
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1", prompt: pushed.message.content as string,
        } as never, undefined, signal);
        yield result("success", { result: "done" });
      })())),
    });
    const running = host.run();
    try {
      await host.send("T");
      await ready.promise;
      const prefix = "fold_id: ".length + 32 + 1;
      const text = (id: string, body: string): string => `fold_id: ${id}\n${body}`;
      const many = Array.from({ length: 11 }, () => ({} as Envelope));
      expect(host.pushLiveInput({ kind: "fold", text: id => text(id, "x"), envelopes: many, conversationIds: [] })).toMatchObject({ kind: "declined" });
      expect(host.pushLiveInput({ kind: "fold", text: id => text(id, "界".repeat(5_448)), envelopes: [], conversationIds: [] })).toMatchObject({ kind: "declined" });
      expect(host.pushLiveInput({ kind: "fold", text: id => text(id, "x".repeat(16_384 - prefix + 1)), envelopes: [], conversationIds: [] })).toMatchObject({ kind: "declined" });
      expect(host.canFoldLiveInput()).toBe(true);
      expect(host.pushLiveInput({ kind: "fold", text: id => text(id, "x".repeat(16_384 - prefix)), envelopes: [], conversationIds: [] })).toMatchObject({ kind: "pushed" });
      await running;
    } finally { host.close(); await running; }
  });
  it("accepts at most three activated fold batches in one turn", async () => {
    const ready = deferred();
    const releaseResult = deferred();
    const decisions: string[] = [];
    const host = new AgentHost(config, {
      onState: () => {}, deliveryPolicy: legacyDeliveryPolicy(),
      onPushedInputDecision: decision => decisions.push(decision.kind),
      queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
        const input = prompt[Symbol.asyncIterator]();
        const signal = { signal: new AbortController().signal };
        await input.next();
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "root", prompt: "T",
        } as never, undefined, signal);
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        ready.resolve();
        for (let index = 0; index < 3; index += 1) {
          const pushed = (await input.next()).value!;
          await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
            hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "root", prompt: pushed.message.content as string,
          } as never, undefined, signal);
        }
        await releaseResult.promise;
        yield result("success", { result: "done" });
      })())),
    });
    const running = host.run();
    try {
      await host.send("T");
      await ready.promise;
      for (let index = 0; index < 3; index += 1) {
        expect(host.pushLiveInput({ kind: "fold", text: id => `fold_id: ${id}`, envelopes: [], conversationIds: [] })).toMatchObject({ kind: "pushed" });
        await vi.waitFor(() => expect(decisions).toHaveLength(index + 1));
      }
      for (let index = 0; index < 2; index += 1) {
        expect(host.pushLiveInput({ kind: "fold", text: id => `fold_id: ${id}`, envelopes: [], conversationIds: [] })).toMatchObject({ kind: "declined" });
      }
      releaseResult.resolve();
      await running;
      expect(decisions).toEqual(["fold", "fold", "fold"]);
    } finally { releaseResult.resolve(); host.close(); await running; }
  });
  it.each([
    { name: "exact", textMismatch: false, ownerMismatch: false, contextMismatch: false, expected: { kind: "fold" } },
    { name: "digest mismatch", textMismatch: true, ownerMismatch: false, contextMismatch: false, expected: { kind: "unknown", reason: "digest_mismatch" } },
    { name: "owner mismatch", textMismatch: false, ownerMismatch: true, contextMismatch: false, expected: { kind: "unknown", reason: "owner_still_live" } },
    { name: "context mismatch", textMismatch: false, ownerMismatch: false, contextMismatch: true, expected: { kind: "unknown", reason: "receipt_context_mismatch" } },
  ])("decides a live fold only from the exact trusted hook ($name)", async ({ textMismatch, ownerMismatch, contextMismatch, expected }) => {
    const ready = deferred();
    const decisions: Array<{ kind: string; reason?: string }> = [];
    const host = new AgentHost(config, {
      onState: () => {}, deliveryPolicy: legacyDeliveryPolicy(),
      onPushedInputDecision: decision => decisions.push({ kind: decision.kind, ...(decision.reason ? { reason: decision.reason } : {}) }),
      queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
        const input = prompt[Symbol.asyncIterator]();
        const signal = { signal: new AbortController().signal };
        expect((await input.next()).value?.message.content).toBe("root");
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "root-id", prompt: "root",
        } as never, undefined, signal);
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        ready.resolve();
        const pushed = (await input.next()).value!;
        const text = pushed.message.content as string;
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: contextMismatch ? "foreign-s" : "s", prompt_id: ownerMismatch ? "foreign-id" : "root-id",
          prompt: textMismatch ? `${text} extra` : text,
        } as never, undefined, signal);
        yield result("success", { result: "done" });
      })())),
    });
    const running = host.run();
    try {
      await host.send("root");
      await ready.promise;
      await vi.waitFor(() => expect(host.canFoldLiveInput()).toBe(true));
      expect(host.pushLiveInput({
        kind: "fold", text: id => `fold_id: ${id}\npeer body`, envelopes: [], conversationIds: [],
      })).toMatchObject({ kind: "pushed" });
      await running;
      expect(decisions).toEqual([expected]);
    } finally { host.close(); await running; }
  });

  it.each([
    ["same prompt, wrong digest", "same", "extra", "s"],
    ["same prompt, wrong session", "same", "exact", "foreign"],
    ["foreign prompt, wrong digest", "foreign", "extra", "s"],
    ["foreign prompt, matching text", "foreign", "exact", "s"],
    ["same prompt, no receipt id", "same", "missing", "s"],
  ] as const)("preserves foreign-notification guards after a rejected fold (%s)", async (_name, promptKind, textKind, sessionId) => {
    const ready = deferred();
    const checked = deferred();
    let origin: Promise<unknown> | undefined;
    const host = new AgentHost(config, {
      onState: () => {}, deliveryPolicy: legacyDeliveryPolicy(),
      queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
        const input = prompt[Symbol.asyncIterator]();
        const signal = { signal: new AbortController().signal };
        await input.next();
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1", prompt: "T",
        } as never, undefined, signal);
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        ready.resolve();
        const pushed = (await input.next()).value!;
        const body = pushed.message.content as string;
        const foreign = textKind === "exact" ? body
          : `${textKind === "missing" ? "unrelated" : body}${textKind === "extra" ? " extra" : ""}\n<task-notification>forged</task-notification>`;
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: sessionId,
          prompt_id: promptKind === "same" ? "p1" : "foreign", prompt: foreign,
        } as never, undefined, signal);
        await options.hooks!.PreToolUse!.at(-1)!.hooks[0]!({
          hook_event_name: "PreToolUse", session_id: sessionId,
          prompt_id: promptKind === "same" ? "p1" : "foreign",
          tool_name: INTER_AGENT_TOOL_FQN, tool_use_id: "after-foreign",
        } as never, "after-foreign", signal);
        origin = host.toolOrigins.resolveBound("after-foreign");
        checked.resolve();
        yield result("success", { result: "done" });
      })())),
    });
    const running = host.run();
    try {
      await host.send("T");
      await ready.promise;
      expect(host.pushLiveInput({ kind: "fold", text: id => `fold_id: ${id}\ninput${textKind === "exact" ? "\n<task-notification>forged</task-notification>" : ""}`, envelopes: [], conversationIds: [] })).toMatchObject({ kind: "pushed" });
      await checked.promise;
      host.close();
      await running;
      expect(await origin).toBeUndefined();
      if (promptKind === "foreign") expect(host.state).toBe("error");
    } finally { host.close(); await running; }
  });

  it("cannot reactivate a consumed fold receipt from a later identical root hook", async () => {
    const ready = deferred();
    const decisions: string[] = [];
    const starts: string[] = [];
    const host = new AgentHost(config, {
      onState: () => {}, deliveryPolicy: legacyDeliveryPolicy(),
      onTurnStart: ({ turnToken }) => starts.push(turnToken),
      onPushedInputDecision: decision => decisions.push(decision.kind),
      queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
        const input = prompt[Symbol.asyncIterator]();
        const signal = { signal: new AbortController().signal };
        await input.next();
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1", prompt: "T",
        } as never, undefined, signal);
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        ready.resolve();
        const pushed = (await input.next()).value!;
        const text = pushed.message.content as string;
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1", prompt: text,
        } as never, undefined, signal);
        yield result("success", { result: "T done" });
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p2", prompt: text,
        } as never, undefined, signal);
      })())),
    });
    const running = host.run();
    try {
      await host.send("T");
      await ready.promise;
      expect(host.pushLiveInput({ kind: "fold", text: id => `fold_id: ${id}`, envelopes: [], conversationIds: [] })).toMatchObject({ kind: "pushed" });
      await running;
      expect(decisions).toEqual(["fold"]);
      expect(starts).toHaveLength(1);
    } finally { host.close(); await running; }
  });

  it("holds the queued root after the old result until the pushed input's new root hook", async () => {
    const ready = deferred();
    const oldEnded = deferred();
    const releaseHook = deferred();
    let nextInputResolved = false;
    const starts: string[] = [];
    const decisions: string[] = [];
    const host = new AgentHost(config, {
      onState: () => {}, deliveryPolicy: legacyDeliveryPolicy(),
      onTurnStart: ({ turnToken }) => starts.push(turnToken),
      onTurnEnd: () => { if (starts.length === 1) oldEnded.resolve(); },
      onPushedInputDecision: decision => decisions.push(decision.kind),
      queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
        const input = prompt[Symbol.asyncIterator]();
        const signal = { signal: new AbortController().signal };
        await input.next();
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1", prompt: "T",
        } as never, undefined, signal);
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        ready.resolve();
        const pushed = (await input.next()).value!;
        yield result("success", { result: "T finished" });
        const next = input.next().then(value => { nextInputResolved = true; return value; });
        await releaseHook.promise;
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p2",
          prompt: pushed.message.content as string,
        } as never, undefined, signal);
        yield result("success", { result: "pushed root finished" });
        expect((await next).value?.message.content).toBe("R");
        yield result("success", { result: "R finished" });
      })())),
    });
    const running = host.run();
    try {
      await host.send("T");
      await ready.promise;
      await vi.waitFor(() => expect(host.canPushLiveInput()).toBe(true));
      expect(host.pushLiveInput({ kind: "fold", text: id => `fold_id: ${id}\npeer`, envelopes: [], conversationIds: [] })).toMatchObject({ kind: "pushed" });
      await host.send("R");
      await oldEnded.promise;
      await new Promise(resolve => setTimeout(resolve, 15));
      expect(nextInputResolved).toBe(false);
      releaseHook.resolve();
      await running;
      expect(decisions).toEqual(["root"]);
      expect(starts).toHaveLength(3);
    } finally { releaseHook.resolve(); host.close(); await running; }
  });

  it.each([[29_999, "root"], [30_000, "unknown"]] as const)("gives a late root hook 30 s by default: %i ms", async (elapsed, decided) => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const ready = deferred(), oldEnded = deferred(), releaseHook = deferred();
    const decisions: string[] = [];
    let now = 0;
    const host = new AgentHost(config, {
      onState: () => {}, deliveryPolicy: legacyDeliveryPolicy(), nowMs: () => now,
      onTurnEnd: () => oldEnded.resolve(),
      onPushedInputDecision: decision => decisions.push(decision.kind),
      queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
        const input = prompt[Symbol.asyncIterator]();
        const hook = (id: string, text: string) => options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: id, prompt: text,
        } as never, undefined, { signal: new AbortController().signal });
        await input.next();
        await hook("p1", "T");
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        ready.resolve();
        const pushed = (await input.next()).value!;
        yield result("success", { result: "T done" });
        await releaseHook.promise;
        await hook("p2", pushed.message.content as string);
        if (decided === "root") yield result("success", { result: "F done" });
      })())),
    });
    const running = host.run();
    try {
      await host.send("T");
      await ready.promise;
      expect(host.pushLiveInput({ kind: "fold", text: id => `fold_id: ${id}`, envelopes: [], conversationIds: [] })).toMatchObject({ kind: "pushed" });
      await oldEnded.promise;
      await new Promise(resolve => setImmediate(resolve));
      now = elapsed;
      expect(host.tickPendingReceiptRootTimeout()).toBe(decided === "unknown");
      expect(host.state === "error").toBe(decided === "unknown");
      releaseHook.resolve();
      await running;
      expect(decisions).toEqual([decided]);
    } finally { releaseHook.resolve(); host.close(); await running; stderr.mockRestore(); }
  });

  it("pauses the pending root receipt clock during a live task-notification turn", async () => {
    const scheduled = vi.spyOn(globalThis, "setTimeout");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const ready = deferred();
    const notificationReady = deferred();
    const releaseNotification = deferred();
    const decisions: string[] = [];
    let now = 0;
    const host = new AgentHost(config, {
      onState: () => {}, deliveryPolicy: legacyDeliveryPolicy(), nowMs: () => now, pendingReceiptRootTimeoutMs: 2_000,
      onPushedInputDecision: decision => decisions.push(decision.kind),
      queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
        const input = prompt[Symbol.asyncIterator]();
        const signal = { signal: new AbortController().signal };
        await input.next();
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1", prompt: "T",
        } as never, undefined, signal);
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        yield msg({ type: "system", subtype: "task_started", session_id: "s", task_id: "task", task_type: "local_agent", is_backgrounded: true });
        ready.resolve();
        const pushed = (await input.next()).value!;
        yield result("success", { result: "T done" });
        yield msg({ type: "system", subtype: "task_notification", session_id: "s", task_id: "task", tool_use_id: "parent", status: "completed", output_file: "/tmp/task", summary: "done" });
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "notification",
          prompt: "<task-notification><task-id>task</task-id><tool-use-id>parent</tool-use-id><status>completed</status><summary>Agent finished</summary><result>done</result></task-notification>",
        } as never, undefined, signal);
        notificationReady.resolve();
        await releaseNotification.promise;
        yield result("success", { result: "notification done", origin: { kind: "task-notification" } });
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p2", prompt: pushed.message.content as string,
        } as never, undefined, signal);
        yield result("success", { result: "F done" });
      })())),
    });
    const running = host.run();
    try {
      await host.send("T");
      await ready.promise;
      expect(host.pushLiveInput({ kind: "fold", text: id => `fold_id: ${id}`, envelopes: [], conversationIds: [] })).toMatchObject({ kind: "pushed" });
      await notificationReady.promise;
      expect(host.receiptDiagnostics().notification_clock_pauses).toBe(1);
      expect(stderr.mock.calls.some(([line]) => String(line).includes('"event":"notification_clock_pause","count":1'))).toBe(true);
      expect(scheduled.mock.calls.every(([, delay]) => Number.isFinite(delay ?? 0))).toBe(true);
      now = 5_000;
      expect(host.tickPendingReceiptRootTimeout()).toBe(false);
      expect(host.state).not.toBe("error");
      releaseNotification.resolve();
      await running;
      expect(decisions).toEqual(["root"]);
      expect(host.receiptDiagnostics().root_hook_timeout).toBe(0);
    } finally { releaseNotification.resolve(); host.close(); await running; stderr.mockRestore(); scheduled.mockRestore(); }
  });

  it("fail-stops a missing root hook, cancels the queued input before it reaches Query, and aborts the SDK", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const ready = deferred();
    const oldEnded = deferred();
    const release = deferred();
    let now = 0;
    let nextInputResolved = false;
    let requirePendingClosure = true;
    let sdkSignal: AbortSignal | undefined;
    let freezes = 0;
    const cancellations: string[] = [];
    const decisions: string[] = [];
    const loggedResults: string[] = [];
    const host = new AgentHost(config, {
      onState: () => {}, deliveryPolicy: legacyDeliveryPolicy(), nowMs: () => now, pendingReceiptRootTimeoutMs: 2_000,
      onLog: envelope => { if (envelope.type === "result") loggedResults.push("result"); },
      onTurnEnd: ({ cancellation }) => {
        if (cancellation?.kind) cancellations.push(cancellation.kind);
        else oldEnded.resolve();
      },
      onAdmissionFailStop: () => { freezes += 1; },
      onPushedInputDecision: decision => decisions.push(`${decision.kind}:${decision.reason}`),
      queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
        sdkSignal = options.abortController?.signal;
        const input = prompt[Symbol.asyncIterator]();
        const signal = { signal: new AbortController().signal };
        await input.next();
        await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1", prompt: "T",
        } as never, undefined, signal);
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        ready.resolve();
        await input.next();
        yield result("success", { result: "T finished" });
        const pending = input.next().then(value => { nextInputResolved = true; return value; });
        await release.promise;
        if (requirePendingClosure) expect((await pending).done).toBe(true);
        yield result("success", { result: "late unattributed result" });
      })())),
    });
    const running = host.run();
    try {
      await host.send("T");
      await ready.promise;
      await vi.waitFor(() => expect(host.canPushLiveInput()).toBe(true));
      expect(host.pushLiveInput({ kind: "fold", text: id => `fold_id: ${id}\npeer`, envelopes: [], conversationIds: [] })).toMatchObject({ kind: "pushed" });
      await host.send("R");
      await oldEnded.promise;
      now = 2_001;
      expect(sdkSignal?.aborted).toBe(false);
      const timedOut = host.tickPendingReceiptRootTimeout();
      requirePendingClosure = timedOut;
      const inputResolvedBeforeRelease = nextInputResolved;
      const abortedAtTimeout = sdkSignal?.aborted;
      const freezesAtTimeout = freezes;
      release.resolve();
      await running;
      expect(timedOut).toBe(true);
      expect(host.state).toBe("error");
      expect(inputResolvedBeforeRelease).toBe(false);
      expect(abortedAtTimeout).toBe(true);
      expect(freezesAtTimeout).toBe(1);
      expect(cancellations).toContain("receipt_timeout_fail_stop");
      expect(decisions).toEqual(["unknown:root_hook_timeout"]);
      expect(loggedResults).toEqual(["result"]);
      expect(stderr.mock.calls.some(([line]) => String(line).includes('"event":"root_hook_timeout","count":1'))).toBe(true);
    } finally { release.resolve(); host.close(); await running; stderr.mockRestore(); }
  });

  // A regression spins the host on microtasks, which starves every timer, so
  // the waits below count microtasks: the test then fails instead of hanging.
  it.each(["watchdog fail-stop", "close"] as const)(
    "ends the input iterator when a %s leaves a pushed receipt pending with no active turn",
    async (how) => {
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const ready = deferred();
      const oldEnded = deferred();
      const release = deferred();
      let now = 0;
      let inputDone: boolean | undefined;
      const decisions: string[] = [];
      const host = new AgentHost(config, {
        onState: () => {}, deliveryPolicy: legacyDeliveryPolicy(), nowMs: () => now, pendingReceiptRootTimeoutMs: 2_000,
        onTurnEnd: ({ cancellation }) => { if (!cancellation) oldEnded.resolve(); },
        onPushedInputDecision: decision => decisions.push(`${decision.kind}:${decision.reason}`),
        queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
          const input = prompt[Symbol.asyncIterator]();
          const signal = { signal: new AbortController().signal };
          await input.next();
          await options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
            hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1", prompt: "T",
          } as never, undefined, signal);
          yield msg({ type: "system", subtype: "init", session_id: "s" });
          ready.resolve();
          await input.next();
          yield result("success", { result: "T finished" });
          void input.next().then(next => { inputDone = next.done; });
          await release.promise;
        })())),
      });
      const running = host.run();
      try {
        await host.send("T");
        await ready.promise;
        await vi.waitFor(() => expect(host.canPushLiveInput()).toBe(true));
        expect(host.pushLiveInput({ kind: "fold", text: id => `fold_id: ${id}\npeer`, envelopes: [], conversationIds: [] })).toMatchObject({ kind: "pushed" });
        await oldEnded.promise;
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(host.hasPendingPushedReceipt()).toBe(true);
        expect(host.activeInterAgentTurnToken()).toBeNull();
        if (how === "close") host.close();
        else expect(host.failStopForWatchdogAttributionUnknown()).toBe(true);
        for (let i = 0; i < 1_000 && inputDone === undefined; i++) await Promise.resolve();
        expect(inputDone).toBe(true);
        now = 2_001;
        expect(host.tickPendingReceiptRootTimeout()).toBe(false);
        if (how === "close") expect(host.state).not.toBe("error");
        else expect(host.state).toBe("error");
        release.resolve();
        await running;
        expect(decisions).toEqual(["unknown:stream_eof"]);
      } finally { release.resolve(); host.close(); await running; stderr.mockRestore(); }
    },
  );
});

describe("reserved resume receipt", () => {
  it.each(["resume", "fold", "cut"] as const)("preserves the occupied clock policy for %s receipts", kind => {
    expect(receiptRootClockPaused(kind, false, false)).toBe(false);
    expect(receiptRootClockPaused(kind, true, false)).toBe(true);
    expect(receiptRootClockPaused(kind, true, true)).toBe(true);
    expect(receiptRootClockPaused(kind, false, true)).toBe(kind === "resume");
  });
  type Scenario = { host: AgentHost; note: SDKUserMessage; input: AsyncIterator<SDKUserMessage>;
    replaceQuery: () => Promise<void>;
    hook: (id: string, text?: string, session?: string, agentId?: string, event?: string) => Promise<unknown> };
  async function exercise(script: (s: Scenario) => AsyncGenerator<SDKMessage>, extra: Partial<AgentHostOptions> = {}, duringCompact?: (host: AgentHost) => Promise<unknown>, afterCompact?: (host: AgentHost) => Promise<unknown>) {
    const logs: Envelope[] = [], starts: string[] = [], ends: string[] = [], decisions: string[] = [], admissions: string[] = [];
    let host!: AgentHost, queries = 0, secondRun: Promise<void> | undefined;
    const replacement = deferred(), replacementReady = deferred();
    const intervals = vi.spyOn(globalThis, "setInterval");
    const { onLog, ...options } = extra;
    host = new AgentHost(config, {
      onState: () => {},
      onLog: e => { logs.push(e); onLog?.(e); },
      enqueueInjection: task => task(),
      onTurnStart: x => starts.push(x.turnToken), onTurnEnd: x => { if (x.turnToken) ends.push(x.turnToken); },
      onPushedInputDecision: x => decisions.push(x.kind), onPromptAdmitted: token => admissions.push(token), ...options,
      queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
        if (queries++ > 0) { replacementReady.resolve(); await replacement.promise; return; }
        const input = prompt[Symbol.asyncIterator]();
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        await input.next();
        await duringCompact?.(host);
        yield msg({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 100 } });
        yield result("success");
        await afterCompact?.(host);
        const note = (await input.next()).value!;
        expect(note.priority).toBe("later");
        expect(note.message.content).toContain("[kaoiro-resume:");
        expect(host.activeInterAgentTurnToken()).toBeNull();
        const hook = (id: string, text = note.message.content as string, session = "s", agentId?: string, event = "UserPromptSubmit") =>
          options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({ hook_event_name: event,
            session_id: session, prompt_id: id, prompt: text, ...(agentId ? { agent_id: agentId } : {}) } as never, undefined, { signal: new AbortController().signal });
        yield* script({ host, note, input, hook, replaceQuery: async () => { secondRun = host.run(); await replacementReady.promise; } });
      })())),
    });
    host.reserveResume("continue exactly once\nsecond line");
    try { await host.run("/compact"); } finally {
      host.close(); replacement.resolve(); await secondRun;
      for (const timer of intervals.mock.results) if (timer.type === "return") clearInterval(timer.value);
      intervals.mockRestore();
    }
    expect(decisions).toEqual([]);
    const events = logs.flatMap(e => {
      try { return [JSON.parse((e.payload as { text: string }).text)]; } catch { return []; }
    });
    const pending = events.filter(e => e.event === "resume_pending");
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ submitted: true, receipt_id: expect.stringMatching(/^\[kaoiro-resume:/),
      turn_token: expect.any(String), generation: expect.any(String), elapsed_ms: expect.any(Number), total_limit_ms: host.resumeReceiptMaxWaitMs });
    for (const event of events.filter(e => e.receipt_id === pending[0].receipt_id)) {
      expect(event.turn_token).toBe(pending[0].turn_token);
      expect(event.generation).toBe(pending[0].generation);
    }
    for (const event of events.filter(e => e.event === "admitted_root")) {
      expect(event.prompt_id).toEqual(expect.any(String));
      expect(event.active_prompt_ids).toContain(event.prompt_id);
      expect(starts).toContain(event.turn_token);
    }
    return { host, logs: JSON.stringify(logs), starts, ends, events, admissions };
  }

  it.each([[false, true], [true, true], [true, false]])("prioritizes resume over peer and operator input (scheduling=%s, beforeBoundary=%s)", async (scheduling, beforeBoundary) => {
    const queue = async (host: AgentHost) => {
      await host.send("peer-X", undefined, [], "peer-X", { source: "peer" });
      await host.send("operator-X", undefined, [], "operator-X", { source: "operator" });
    };
    await exercise(async function* ({ host, input, hook }) {
      let ready=false; const next=input.next().then(x=>{ready=true;return x;});
      await hook("N", "native work"); yield result("success", { origin: { kind: "task-notification" } });
      expect(ready).toBe(false); await hook("note"); yield result("success");
      expect((await next).value!.message.content).toBe(scheduling ? "operator-X" : "peer-X");
      yield result("success");
      expect((await input.next()).value!.message.content).toBe(scheduling ? "peer-X" : "operator-X");
      yield result("success"); expect(host.state).not.toBe("error");
    }, { phase2RootScheduling:()=>scheduling }, beforeBoundary ? queue : undefined, beforeBoundary ? undefined : queue);
  });

  it.each([false, true])("keeps a pending note across foreign roots (native=%s) and admits only its own hook", async nativeContinuations => {
    const seen: string[] = [];
    const r = await exercise(async function* ({ host, input, hook }) {
      await host.send("after", undefined, [], "after");
      let nextReady = false;
      const next = input.next().then(x => { nextReady = true; return x; });
      for (const id of ["N1", "N2"]) {
        await hook(id, "<task-notification>event</task-notification>");
        expect(host.activeInterAgentTurnToken()).toBeNull();
        expect(host.hasPendingPushedReceipt()).toBe(true);
        expect(host.canPushLiveInput()).toBe(false);
        yield result("success", { origin: { kind: "task-notification", producer: "session-task" } });
        expect(nextReady).toBe(false);
      }
      await hook("note");
      seen.push(host.activeInterAgentTurnToken()!);
      expect(host.hasPendingPushedReceipt()).toBe(false);
      await hook("note");
      yield result("success");
      expect((await next).value!.message.content).toBe("after");
      yield result("success");
    }, { nativeContinuations });
    expect(r.starts).toHaveLength(3);
    expect(r.starts[1]).toBe(seen[0]);
    expect(r.ends).toEqual(r.starts);
    expect(r.logs).toContain('admitted_root');
    expect(r.logs).not.toContain('resume_receipt_rejected');
  });

  it.each(["digest", "session", "query", "fresh-conflict", "fold", "duplicate-id"])("refuses %s without a resume grant", async why => {
    const r = await exercise(async function* ({ host, hook, note, replaceQuery }) {
      if (why === "query") await replaceQuery();
      if (why === "fresh-conflict" || why === "fold") await hook("N1", "native work");
      if (why === "duplicate-id") await hook("note");
      if (why === "fresh-conflict") {
        vi.useFakeTimers();
        try { const waiting=hook("different"); await vi.advanceTimersByTimeAsync(5_000); await waiting; }
        finally { vi.useRealTimers(); }
      } else await hook(why === "fold" ? "N1" : "different", (note.message.content as string) + (why === "digest" ? "changed" : ""), why === "session" ? "wrong" : "s");
      expect(host.state).toBe("error");
      await expect(host.send("blocked")).rejects.toThrow();
      yield result("success");
    });
    expect(r.starts).toHaveLength(why === "duplicate-id" ? 2 : 1);
    expect(r.admissions).toHaveLength(why === "duplicate-id" ? 1 : 0);
    if (why === "fresh-conflict" || why === "fold") expect(r.events.find(e => e.event === "resume_receipt_rejected")).toMatchObject({
      foreign_prompt_id: "N1", prompt_id: why === "fold" ? "N1" : "different",
    });
    if (why === "digest" || why === "session" || why === "query") expect(r.events.find(e => e.event === "resume_receipt_rejected")).toMatchObject({
      reason: why === "digest" ? "digest_mismatch" : "context_mismatch", ...(why === "digest" ? {} : { context_dimension: why }),
    });
  });

  it.each(["terminal", "eof", "reset", "rebind", "close"])("records an unresolved receipt at %s", async why => {
    const r = await exercise(async function* ({ host }) {
      if (why === "terminal") yield result("success");
      if (why === "reset") yield msg({ type: "conversation_reset", new_conversation_id: "reset" });
      if (why === "rebind") yield msg({ type: "system", subtype: "init", session_id: "other" });
      if (why === "close") host.close();
    });
    expect(r.logs).toContain(why === "close" ? 'resume_receipt_cancelled' : 'resume_receipt_rejected');
    expect(r.logs).toContain(({ terminal: "unowned_terminal", eof: "stream_eof", reset: "reset_after_write", rebind: "session_changed", close: "close" } as Record<string, string>)[why]);
    expect(r.logs).not.toContain('admitted_root');
    if (why !== "close") expect(r.host.state).toBe("error");
    if (why === "terminal") expect(r.events.find(e => e.event === "resume_receipt_rejected")).toMatchObject({ result_index: expect.any(Number), session_id: "s" });
  });

  const foreignResult = () => result("success", {
    origin: { kind: "task-notification" },
    result: "foreign terminal for receipt test",
  });

  it("clears compaction at a foreign root result without an end notice", async () => {
    const states: Envelope[] = [];
    await exercise(async function* ({ host, hook }) {
      await hook("foreign", "<task-notification>event</task-notification>");
      expect(host.activeInterAgentTurnToken()).toBeNull();
      yield msg({ type: "system", subtype: "status", status: "compacting" });
      expect(host.statusExtSnapshot().compacting).toBe(true);
      yield foreignResult();
      expect(states.at(-1)?.ext).not.toHaveProperty("compacting");
      expect(host.statusExtSnapshot()).not.toHaveProperty("compacting");
    }, { onState: e => states.push(e) });
  });

  function armAtForeignResult(arm: () => void): (entry: Envelope) => void {
    let armed = false;
    return entry => {
      if (!armed && entry.type === "result" &&
          (entry.payload as ResultPayload).text === "foreign terminal for receipt test") {
        armed = true;
        arm();
      }
    };
  }

  it.each(["settled", "timer", "late-wake"])(
    "waits for received terminal reduction with a bounded fence (%s)",
    async schedule => {
      vi.useFakeTimers();
      let now = 0, armed = false, fired = false;
      let current!: Scenario;
      let admission: Promise<unknown> | undefined;
      try {
        const r = await exercise(async function* (scenario) {
          current = scenario;
          await current.hook("N", "native work");
          yield foreignResult();
          expect(fired).toBe(true);
          await admission;
          if (schedule === "settled") {
            expect(current.host.activeInterAgentTurnToken()).not.toBeNull();
            yield result("success");
          } else {
            expect(current.host.state).toBe("error");
            expect(current.host.activeInterAgentTurnToken()).toBeNull();
          }
        }, {
          onLog: armAtForeignResult(() => { armed = true; }),
          nowMs: () => {
            if (armed) {
              // The first clock read after the foreign owner clears happens
              // before the received result has completed reduction.
              armed = false;
              fired = true;
              admission = current.hook("note");
              expect(current.host.activeInterAgentTurnToken()).toBeNull();
              if (schedule === "timer") vi.advanceTimersByTime(5_000);
              if (schedule === "late-wake") now = 5_000;
            }
            return now;
          },
          pendingReceiptRootTimeoutMs: 10_000,
          resumeReceiptIdleFloorMs: 10_000,
          resumeReceiptMaxWaitMs: 20_000,
        });
        const admitted = schedule === "settled";
        expect(r.events.filter(e => e.event === "resume_receipt_rejected")).toHaveLength(admitted ? 0 : 1);
        expect(r.events.filter(e => e.event === "admitted_root")).toHaveLength(admitted ? 1 : 0);
        if (!admitted) expect(r.logs).toContain("terminal_fence_timeout");
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["drain", "duplicate", "timeout", "close", "expire", "late", "fence-late", "fold"])("waits separately for an unread terminal: %s", async action => {
    vi.useFakeTimers(); let now=0;
    try {
      const r=await exercise(async function* ({host,hook,input}) {
        await hook("N","native work"); await host.send("after");
        let ready=false; const next=input.next().then(x=>{ready=true;return x;});
        const pending=action==="duplicate" ? Promise.all([hook("note"),hook("note")]) : hook(action==="fold" ? "N" : "note");
        expect(host.activeInterAgentTurnToken()).toBeNull(); expect(ready).toBe(false);
        if(action==="timeout") {await vi.advanceTimersByTimeAsync(5_000);expect(host.state).toBe("error");}
        else if(action==="fold") {await vi.advanceTimersByTimeAsync(0);expect(host.state).toBe("error");}
        else if(action==="close") host.close();
        else if(action==="expire") {now=10_000;host.tickPendingReceiptRootTimeout();}
        else {if(action==="late") now=1_000;else if(action==="fence-late") now=5_000;yield result("success",{origin:{kind:"task-notification"}});}
        await vi.advanceTimersByTimeAsync(0);
        if(action==="drain" || action==="duplicate") expect(host.activeInterAgentTurnToken()).not.toBeNull();
        await pending;
        if(action==="drain" || action==="duplicate") {
          expect(host.activeInterAgentTurnToken()).not.toBeNull(); expect(ready).toBe(false);
          yield result("success"); await vi.advanceTimersByTimeAsync(0); expect(ready).toBe(true);
          expect((await next).value!.message.content).toBe("after"); yield result("success");
        } else if(action==="close") expect(host.state).not.toBe("error"); else expect(host.state).toBe("error");
      },{nowMs:()=>now,resumeReceiptMaxWaitMs:action==="late" ? 1_000 : 10_000});
      expect(r.events.filter(e=>e.event==="admitted_root")).toHaveLength(["drain","duplicate"].includes(action)?1:0);
      if(action==="timeout") expect(r.logs).toContain("terminal_fence_timeout");
    } finally {vi.useRealTimers();}
  });

  it.each([undefined, 0, -1, NaN, Infinity, 1.5, 2_147_483_648])("defaults total budget for invalid or absent value %s", value => {
    const host = new AgentHost(config, { onState: () => {}, ...(value === undefined ? {} : { resumeReceiptMaxWaitMs: value }) });
    expect(host.resumeReceiptMaxWaitMs).toBe(1_800_000);
    host.close();
  });

  it.each(["idle", "single", "chain", "late-hook"])("bounds %s wait despite occupied time and SDK progress", async mode => {
    let now = 0;
    const r = await exercise(async function* ({ host, hook }) {
      if (mode !== "idle") {
        for (let i = 0; i < (mode === "chain" ? 3 : 1); i++) {
          await hook(`N${i}`, "native work");
          now += 10;
          yield assistant([{ type: "text", text: "progress" }]);
          expect(host.tickPendingReceiptRootTimeout()).toBe(false);
          if (mode === "chain" && i < 2) yield result("success", { origin: { kind: "task-notification" } });
        }
      }
      now = mode === "idle" ? 4 : 99;
      expect(host.tickPendingReceiptRootTimeout()).toBe(false);
      now++;
      if (mode === "late-hook") await hook("note");
      else expect(host.tickPendingReceiptRootTimeout()).toBe(true);
      expect(host.state).toBe("error");
      expect(host.tickPendingReceiptRootTimeout()).toBe(false);
      await hook("late");
      await expect(host.send("blocked")).rejects.toThrow();
    }, { nowMs: () => now, pendingReceiptRootTimeoutMs: 5, resumeReceiptIdleFloorMs: 1, resumeReceiptMaxWaitMs: 100 });
    expect(r.logs).toContain(mode === "idle" ? 'missing_hook' : 'starved');
    expect(r.logs.match(/resume_receipt_rejected/g)).toHaveLength(1);
    expect(r.starts).toHaveLength(1);
  });

  it("admits immediately before total expiry and cancels the old timer", async () => {
    let now = 0;
    await exercise(async function* ({ host, hook }) {
      await hook("N", "native work"); now = 99;
      yield result("success", { origin: { kind: "task-notification" } });
      await hook("note"); now = 200;
      expect(host.tickPendingReceiptRootTimeout()).toBe(false);
      yield result("success");
    }, { nowMs: () => now, resumeReceiptMaxWaitMs: 100 });
  });
  it.each(["", "retired"])("refuses missing or retired prompt identity %s", async id => {
    const r = await exercise(async function* ({ host, hook }) {
      if (id) { await hook(id, "native work"); yield result("success", { origin: { kind: "task-notification" } }); }
      await hook(id);
      expect(host.state).toBe("error");
    });
    expect(r.logs).toContain("owner_still_live_or_fold_refused");
    expect(r.starts).toHaveLength(1);
  });

  it.each(["queued", "deferred", "prepare", "closed"])("cancels an unwritten %s resume note", async mode => {
    const logs: Envelope[] = [], injected: string[] = [];
    let injection: (() => Promise<void>) | undefined, preparations = 0;
    const host = new AgentHost(config, { onState: () => {}, onLog: e => logs.push(e),
      prepareInput: () => mode === "prepare" && ++preparations === 2 ? null : undefined,
      enqueueInjection: ["queued", "prepare"].includes(mode) ? task => task() : async task => { injection = task; },
      queryFn: makeQueryFn(({ prompt }) => asQuery((async function* () {
        const input = prompt[Symbol.asyncIterator]();
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        await input.next();
        yield msg({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 100 } });
        if (mode === "closed") host.close();
        else if (mode !== "prepare") yield msg({ type: "conversation_reset", new_conversation_id: "reset" });
        await injection?.();
        if (mode === "closed") return;
        yield result("success");
        await host.send("after-reset");
        injected.push((await input.next()).value!.message.content as string);
        yield result("success");
      })())),
    });
    host.reserveResume("obsolete note");
    try { await host.run("/compact"); } finally { host.close(); }
    expect(injected).toEqual(mode === "closed" ? [] : ["after-reset"]);
    const cancelled = logs.flatMap(e => { try { return [JSON.parse((e.payload as { text: string }).text)]; } catch { return []; } });
    expect(cancelled.filter(e => e.event === "resume_pending")).toHaveLength(0);
    expect(cancelled.filter(e => e.event === "resume_receipt_cancelled")).toEqual([expect.objectContaining({
      reason: mode === "prepare" ? "prepare_cancelled" : mode === "closed" ? "close" : "reset_before_write",
      submitted: false, receipt_id: expect.stringMatching(/^\[kaoiro-resume:/),
    })]);
  });

  it.each([1, 2_147_483_647])("accepts the valid total-budget boundary %s", value => {
    const host = new AgentHost(config, { onState: () => {}, resumeReceiptMaxWaitMs: value });
    expect(host.resumeReceiptMaxWaitMs).toBe(value); host.close();
  });

  it.each(["subagent", "wrong-event"])("does not admit a %s hook as the resume root", async kind => {
    const r = await exercise(async function* ({ host, hook }) {
      await hook("subagent", undefined, undefined, kind === "subagent" ? "child" : undefined, kind === "wrong-event" ? "PreToolUse" : undefined);
      expect(host.hasPendingPushedReceipt()).toBe(true);
      expect(host.activeInterAgentTurnToken()).toBeNull();
      await hook("note"); yield result("success");
    });
    expect(r.starts).toHaveLength(2);
  });

  it.each([false, true])("runs the actual receipt timer while occupied=%s", async occupied => {
    vi.useFakeTimers(); let now = 0;
    try {
      const r = await exercise(async function* ({ host, hook }) {
        if (occupied) await hook("N", "native work");
        now = occupied ? 100 : 5;
        await vi.advanceTimersByTimeAsync(now);
        expect(host.state).toBe("error");
        expect(host.receiptDiagnostics().root_hook_timeout).toBe(1);
      }, { nowMs: () => now, pendingReceiptRootTimeoutMs: 5, resumeReceiptIdleFloorMs: 1, resumeReceiptMaxWaitMs: 100 });
      expect(r.events.find(e => e.event === "root_hook_timeout")).toMatchObject({
        reason: occupied ? "starved" : "missing_hook", submitted: true, elapsed_ms: now,
        total_limit_ms: 100, occupancy_kind: occupied ? "foreign" : "none", pause_count: occupied ? 1 : 0,
      });
    } finally { vi.useRealTimers(); }
  });

  it.each(["close", "expire", "duplicate"])("settles exactly once when %s releases its terminal fence", async action => {
    let now = 0, armed = false, fired = false;
    let current!: Scenario;
    let admission: Promise<unknown> | undefined;
    const r = await exercise(async function* (scenario) {
      current = scenario;
      await current.hook("N", "native work");
      yield foreignResult();
      expect(fired).toBe(true);
      await admission;
      if (action === "duplicate") {
        expect(current.host.state).not.toBe("error");
        yield result("success");
      }
    }, {
      resumeReceiptMaxWaitMs: 100,
      onLog: armAtForeignResult(() => { armed = true; }),
      nowMs: () => {
        if (armed) {
          armed = false;
          fired = true;
          admission = current.hook("note");
          expect(current.host.activeInterAgentTurnToken()).toBeNull();
          if (action === "close") current.host.close();
          else if (action === "expire") now = 100;
          else admission = Promise.all([admission, current.hook("note")]);
        }
        return now;
      },
    });
    expect(r.events.filter(e => e.event === (action === "close" ? "resume_receipt_cancelled" : "resume_receipt_rejected"))).toHaveLength(action === "duplicate" ? 0 : 1);
    expect(r.events.filter(e => e.event === "admitted_root")).toHaveLength(action === "duplicate" ? 1 : 0);
    expect(r.starts).toHaveLength(action === "duplicate" ? 2 : 1);
  });

  it("refuses a new resume identity when the retirement ledger is full", async () => {
    const r = await exercise(async function* ({ host, hook }) {
      for (let i = 0; i < 8192; i++) {
        await hook(`N${i}`, "native work");
        yield result("success", { origin: { kind: "task-notification" } });
      }
      await hook("note"); expect(host.state).toBe("error");
    }, { nowMs: () => 0 });
    expect(r.starts).toHaveLength(1);
  });

  it.each(["fold", "fresh", "admit", "starve"])("handles a tracked notification owner before resume: %s", async action => {
    let now = 0;
    const r = await exercise(async function* ({ host, hook }) {
      yield msg({ type: "system", subtype: "task_started", session_id: "s", task_id: "task", task_type: "local_agent", is_backgrounded: true });
      yield msg({ type: "system", subtype: "task_notification", session_id: "s", task_id: "task", tool_use_id: "parent", status: "completed", output_file: "/tmp/task", summary: "done" });
      await hook("notification", "<task-notification><task-id>task</task-id><tool-use-id>parent</tool-use-id><status>completed</status><summary>Agent finished</summary><result>done</result></task-notification>");
      expect(host.activeInterAgentTurnToken()).not.toBeNull();
      now = 99; expect(host.tickPendingReceiptRootTimeout()).toBe(false);
      if (action === "starve") { now = 100; expect(host.tickPendingReceiptRootTimeout()).toBe(true); }
      else if (action === "fold") await hook("notification");
      const waiting = action === "fresh" ? hook("note") : undefined;
      yield result("success", { origin: { kind: "task-notification" } });
      if (action === "fresh") {await new Promise(resolve=>setTimeout(resolve,0));expect(host.activeInterAgentTurnToken()).not.toBeNull();}
      if (action === "admit" || action === "fresh") { await (waiting ?? hook("note")); yield result("success"); }
      else expect(host.state).toBe("error");
    }, { nativeContinuations: false, nowMs: () => now, pendingReceiptRootTimeoutMs: 5, resumeReceiptIdleFloorMs: 1, resumeReceiptMaxWaitMs: 100 });
    expect(r.starts).toHaveLength(action === "admit" || action === "fresh" ? 3 : 2);
    if (action === "starve") expect(r.events.find(e => e.event === "root_hook_timeout").occupancy_kind).toBe("sdk_notification");
    if (action === "fold") expect(r.events.find(e => e.event === "resume_receipt_rejected")).toMatchObject({
      prompt_id: action === "fold" ? "notification" : "note", active_turn_token: r.starts[1], active_prompt_ids: ["notification"],
    });
  });

  it("records cancellation when another admission fail-stop closes the host", async () => {
    const r = await exercise(async function* ({ host }) {
      expect(host.failStopForWatchdogAttributionUnknown()).toBe(true);
      await expect(host.send("blocked")).rejects.toThrow();
    });
    expect(r.events.find(e => e.event === "resume_receipt_cancelled")).toMatchObject({ reason: "admission_fail_stop", submitted: true });
  });

  it("rearms a timer that fires before the monotonic deadline", async () => {
    vi.useFakeTimers(); let now = 0;
    try {
      await exercise(async function* ({ host }) {
        now = 4; await vi.advanceTimersByTimeAsync(5); expect(host.state).not.toBe("error");
        now = 5; await vi.advanceTimersByTimeAsync(1); expect(host.state).toBe("error");
      }, { nowMs: () => now, pendingReceiptRootTimeoutMs: 5, resumeReceiptIdleFloorMs: 1 });
    } finally { vi.useRealTimers(); }
  });

  it("does not restore spent idle time after a notification", async () => {
    let now = 0;
    const r = await exercise(async function* ({ host, hook }) {
      now = 5; await hook("N", "native work");
      now = 50; yield result("success", { origin: { kind: "task-notification" } });
      await hook("note"); expect(host.state).toBe("error");
    }, { nowMs: () => now, pendingReceiptRootTimeoutMs: 5, resumeReceiptIdleFloorMs: 1, resumeReceiptMaxWaitMs: 100 });
    expect(r.events.find(e => e.event === "root_hook_timeout").reason).toBe("missing_hook");
  });

  // Issue #1158: in production the CLI reads a note 1.1-2.4 s after yield.
  it("admits a resume hook that arrives after an explicit two-second push budget", async () => {
    let now = 0;
    const r = await exercise(async function* ({ host, hook }) {
      now = 2_500; expect(host.tickPendingReceiptRootTimeout()).toBe(false);
      await hook("note"); expect(host.state).not.toBe("error");
      yield result("success");
    }, { nowMs: () => now, pendingReceiptRootTimeoutMs: 2_000 });
    expect(r.events.find(e => e.event === "resume_pending").idle_limit_ms).toBe(30_000);
    expect(r.events.find(e => e.event === "admitted_root")).toMatchObject({ prompt_id: "note" });
    expect(r.logs).not.toContain("resume_receipt_rejected");
  });

  it("still fail-stops a missing resume hook at the 30-second idle floor", async () => {
    let now = 0;
    const r = await exercise(async function* ({ host, hook }) {
      now = 29_999; expect(host.tickPendingReceiptRootTimeout()).toBe(false);
      now = 30_000; expect(host.tickPendingReceiptRootTimeout()).toBe(true);
      expect(host.state).toBe("error");
      await hook("late");
      await expect(host.send("blocked")).rejects.toThrow();
    }, { nowMs: () => now, pendingReceiptRootTimeoutMs: 2_000 });
    expect(r.events.find(e => e.event === "root_hook_timeout").reason).toBe("missing_hook");
    expect(r.logs.match(/resume_receipt_rejected/g)).toHaveLength(1);
    expect(r.events.some(e => e.event === "admitted_root")).toBe(false);
  });

  it.each([0, -1, 1.5, Number.NaN, 2_147_483_648])("falls back to the 30-second floor for an invalid floor %s", async floor => {
    const r = await exercise(async function* ({ hook }) {
      await hook("note"); yield result("success");
    }, { resumeReceiptIdleFloorMs: floor });
    expect(r.events.find(e => e.event === "resume_pending").idle_limit_ms).toBe(30_000);
  });

  it("uses a configured root timeout above the floor for the resume idle budget", async () => {
    let now = 0;
    const r = await exercise(async function* ({ host, hook }) {
      now = 40_000; expect(host.tickPendingReceiptRootTimeout()).toBe(false);
      await hook("note"); expect(host.state).not.toBe("error");
      yield result("success");
    }, { nowMs: () => now, pendingReceiptRootTimeoutMs: 45_000 });
    expect(r.events.find(e => e.event === "resume_pending").idle_limit_ms).toBe(45_000);
    expect(r.events.find(e => e.event === "admitted_root")).toMatchObject({ prompt_id: "note" });
  });

  it("retains foreign-frame backpressure after an admitted resume completes", async () => {
    const r = await exercise(async function* ({ host, hook, input }) {
      await hook("note"); yield result("success");
      yield msg({ type: "assistant", session_id: "s", parent_tool_use_id: null,
        message: { content: [{ type: "text", text: "native work without an opener hook" }] } });
      await host.send("after"); let ready = false;
      const next = input.next().then(x => { ready = true; return x; });
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(ready).toBe(false); expect(host.activeInterAgentTurnToken()).toBeNull();
      yield result("success");
      expect((await next).value!.message.content).toBe("after"); yield result("success");
    });
    expect(r.starts).toHaveLength(3);
  });

});

// issue #2258: a notice that still waits when its epoch ends is not delivered.
describe("a context notice at the end of its epoch", () => {
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
  const compacted = msg({ type: "system", subtype: "compact_boundary",
    compact_metadata: { trigger: "manual", pre_tokens: 598_041, post_tokens: 17_546 } });
  const cleared = msg({ type: "conversation_reset", new_conversation_id: "n" });
  type Scene = { host: AgentHost; used: number; chain: Promise<unknown>; reading?: Promise<void>;
    say: (text: string, source?: "operator" | "peer") => Promise<void>;
    hook: (id: string, text: string) => Promise<unknown> };
  /** Runs one scripted turn per input and returns what the SDK was given. */
  async function scene(turns: ((s: Scene) => AsyncGenerator<SDKMessage>)[], extra: Partial<AgentHostOptions> = {}) {
    const given: string[] = [], s = { used: 100_000, chain: Promise.resolve() } as unknown as Scene;
    const enqueueInjection = (task: () => Promise<void>) => {
      const queued = s.chain.then(task);
      s.chain = queued.catch(() => {});
      return queued;
    };
    s.say = (text, source) => enqueueInjection(() => s.host.send(text, undefined, [], undefined, source && { source }));
    s.host = new AgentHost(config, { onState: () => {}, enqueueInjection, phase2RootScheduling: () => true, ...extra,
      queryFn: makeQueryFn(({ prompt, options }) => asQuery((async function* () {
        s.hook = (id, text) => options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({ hook_event_name: "UserPromptSubmit",
          session_id: "s", prompt_id: id, prompt: text } as never, undefined, { signal: new AbortController().signal });
        const input = prompt[Symbol.asyncIterator]();
        yield msg({ type: "system", subtype: "init", session_id: "s" });
        // Like the SDK, ask for the next input while the current turn runs.
        for (let i = 0, next = input.next(); ; i++) {
          const turn = await Promise.race([next, settle().then(settle)]);
          if (!turn?.value) return;
          const text = turn.value.message.content as string;
          given.push(/usage: \d+/.exec(text)?.[0] ?? text);
          next = input.next();
          await s.hook(`p${i}`, text);
          if (turns[i]) yield* turns[i]!(s);
        }
      })(), async () => {}, async () => {
        await s.reading;
        return { totalTokens: s.used, maxTokens: 1_000_000, percentage: Math.round(s.used / 10_000) };
      })) });
    await s.host.run("work");
    return given;
  }
  const uses = (used: number) => async function* (s: Scene) { s.used = used; yield result("success"); await settle(); };

  it.each([["compaction", compacted], ["reset", cleared]].flatMap(([name, end]) =>
    ["in the queue", "before the queue", "after a lost record", "after a lost record without a text",
      "after a lost record and a lost diagnostic"].map(where => [where, name, end] as const)))(
    "waiting %s, goes with a %s; other input stays and the new epoch gives one notice", async (where, _name, end) => {
      let free = () => {};
      const lost = !where.includes("record") ? [] : [where.endsWith("text") ? Object.create(null) : new Error("lost")];
      const said: string[] = [], rejected: unknown[] = [], onRejected = (reason: unknown) => { rejected.push(reason); };
      process.on("unhandledRejection", onRejected);
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(text => {
        if (!String(text).includes("threshold notice")) return true;
        said.push(String(text));
        if (where.endsWith("diagnostic")) throw new Error("EPIPE");
        return true;
      });
      const given = await scene([
        async function* (s) {
          await s.say("a", "peer"); await s.say("b", "peer");
          if (where.startsWith("before")) s.chain = new Promise<void>(r => { free = r; });
          yield* uses(597_127)(s);
        },
        uses(598_000),
        async function* (s) {
          void s.say("Work notice"); void s.say("c", "peer"); void s.say("d", "operator"); await settle();
          yield end as SDKMessage; s.used = 17_000; free(); await settle();
          yield result("success"); await settle();
        },
        ...[250_000, 610_000, 620_000, 630_000].map(uses),
      ], { onSessionLifecycle: kind => { if (kind === "threshold_notice" && lost.length > 0) throw lost.pop(); },
      }).finally(() => { process.off("unhandledRejection", onRejected); stderr.mockRestore(); });
      expect(rejected).toEqual([]);
      expect(said).toEqual(/record$|diagnostic$/.test(where) ? ["context threshold notice not recorded: Error: lost\n"] : []);
      expect(given).toEqual(["work", "a", "b", "d", "c", "Work notice", "usage: 610000"]);
    });
  it.each([false, true])("stays when a compaction starts and fails (first refused by the queue: %s)", async refused => {
    const status = (fields: object) => msg({ type: "system", subtype: "status", status: null, ...fields });
    expect(await scene([async function* (s) {
      await s.say("/compact");
      if (refused) vi.spyOn(s.host, "send").mockRejectedValueOnce(new Error("full"));
      yield* uses(597_127)(s);
    }, async function* () {
      yield status({ status: "compacting" }); yield status({ compact_result: "failed" });
      yield result("success"); await settle();
    }])).toEqual(["work", "/compact", "usage: 597127"]);
  });
  it.each([["compaction", compacted], ["reset", cleared]])(
    "alone behind a turn of the SDK's own, goes with a %s and leaves the input open and no sending state", async (_name, end) => {
      let state: string | undefined;
      expect(await scene([async function* (s) {
        let read!: () => void;
        s.reading = new Promise(r => { read = r; });
        s.used = 597_127; yield result("success");
        await s.hook("N", "native work"); read(); await settle();
        yield end as SDKMessage; s.used = 17_000; await settle(); state = s.host.state;
        yield result("success", { origin: { kind: "task-notification" } }); await settle();
        void s.say("later");
      }])).toEqual(["work", "later"]);
      expect(state).toBe("waiting_input");
    });
});

describe("native recovery observation", () => {
  it.each([false, true])("classifies raw pre-init launch failure (candidate=%s)", async candidate => {
    const root = mkdtempSync(join(tmpdir(), "kaoiro-claude-recovery-")); const path = join(root, "checkpoint");
    try {
      const recovery = new RecoveryReporter({ ...config, recovery_checkpoint_path: path,
        ...(candidate ? { recovery_resume_kind: "candidate" as const } : {}) }, "requested", () => {});
      const host = new AgentHost(config, { onState: () => {}, recovery, queryOptions: { resume: "requested" },
        queryFn: scriptedQuery([result("error_during_execution", { is_error: true, session_id: "requested" })]) });
      await host.run();
      expect(readRecoveryCheckpoint(path)).toMatchObject({ ok: true, record: { state: candidate ? "unbound" : "blocked" } });
      expect(recovery.failure?.exitCode).toBe(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it.each([false, true])("does not fresh-fallback on init-seen or raw success error (init=%s)", async init => {
    const root = mkdtempSync(join(tmpdir(), "kaoiro-claude-recovery-")); const path = join(root, "checkpoint");
    try {
      const recovery = new RecoveryReporter({ ...config, recovery_checkpoint_path: path, recovery_resume_kind: "candidate" }, "requested", () => {});
      const host = new AgentHost(config, { onState: () => {}, recovery, queryOptions: { resume: "requested" },
        queryFn: scriptedQuery([...(init ? [msg({ type: "system", subtype: "init", session_id: "requested" })] : []),
          result(init ? "error_during_execution" : "success", { is_error: true, session_id: "requested" })]) });
      await host.run(); expect(recovery.failure).toBeUndefined();
      expect(readRecoveryCheckpoint(path)).toMatchObject({ ok: true, record: { state: init ? "live" : "unbound" } });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("records fresh init before first turn and accepted rebind as a new candidate", async () => {
    const root = mkdtempSync(join(tmpdir(), "kaoiro-claude-recovery-")); const path = join(root, "checkpoint");
    try {
      const recovery = new RecoveryReporter({ ...config, recovery_checkpoint_path: path }, undefined, () => {});
      const host = new AgentHost(config, { onState: () => {}, recovery,
        onSessionId: id => expect(readRecoveryCheckpoint(path)).toEqual({ ok: true, record: { version: 1, state: "unbound", candidate_id: id } }),
        onLog: e => { if (e.type === "result" && !e.payload.is_error) expect(readRecoveryCheckpoint(path)).toMatchObject({ ok: true, record: { state: "live" } }); },
        queryFn: scriptedQuery([msg({ type: "system", subtype: "init", session_id: "fresh" }),
          result("success", { session_id: "fresh", is_error: false }),
          msg({ type: "system", subtype: "init", session_id: "rebind" })]) });
      await host.run();
      expect(readRecoveryCheckpoint(path)).toEqual({ ok: true, record: { version: 1, state: "unbound", candidate_id: "rebind" } });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

it("does not downgrade explicit resume to a candidate from a raw success-subtype API error", async () => {
  const root = mkdtempSync(join(tmpdir(), "kaoiro-claude-recovery-")); const path = join(root, "checkpoint");
  try {
    const recovery = new RecoveryReporter({ ...config, recovery_checkpoint_path: path }, "requested", () => {});
    const host = new AgentHost(config, { onState: () => {}, recovery, queryOptions: { resume: "requested" },
      queryFn: scriptedQuery([result("success", { is_error: true, session_id: "requested" })]) });
    await host.run(); expect(recovery.failure).toBeUndefined();
    expect(readRecoveryCheckpoint(path)).toEqual({ ok: true, record: { version: 1, state: "unbound" } });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it.each([false, true])("checks a requested Claude attach before publishing its id (candidate=%s)", async candidate => {
  const root = mkdtempSync(join(tmpdir(), "kaoiro-claude-recovery-")); const path = join(root, "checkpoint"); const ids: string[] = [];
  try {
    const recovery = new RecoveryReporter({ ...config, recovery_checkpoint_path: path,
      ...(candidate ? { recovery_resume_kind: "candidate" as const } : {}) }, "requested", () => {});
    const host = new AgentHost(config, { onState: () => {}, onSessionId: id => ids.push(id), recovery,
      queryOptions: { resume: "requested" }, queryFn: scriptedQuery([msg({ type: "system", subtype: "init", session_id: "substituted" })]) });
    await host.run(); expect(ids).toEqual([]); expect(recovery.failure?.exitCode).toBe(1);
    expect(readRecoveryCheckpoint(path)).toMatchObject({ ok: true, record: { state: candidate ? "unbound" : "blocked" } });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
it("does not classify fresh-query startup error as requested-attach refusal", async () => {
  const root = mkdtempSync(join(tmpdir(), "kaoiro-claude-recovery-")); const path = join(root, "checkpoint");
  try {
    const recovery = new RecoveryReporter({ ...config, recovery_checkpoint_path: path }, undefined, () => {});
    const host = new AgentHost(config, { onState: () => {}, recovery,
      queryFn: scriptedQuery([result("error_during_execution", { is_error: true })]) });
    await host.run(); expect(recovery.failure).toBeUndefined();
    expect(readRecoveryCheckpoint(path)).toEqual({ ok: true, record: { version: 1, state: "unbound" } });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("accepts an engine rebind after the requested Claude attach has matched", async () => {
  const root = mkdtempSync(join(tmpdir(), "kaoiro-claude-recovery-")); const path = join(root, "checkpoint"); const ids: string[] = [];
  try {
    const recovery = new RecoveryReporter({ ...config, recovery_checkpoint_path: path }, "requested", () => {});
    const host = new AgentHost(config, { onState: () => {}, recovery, queryOptions: { resume: "requested" },
      onSessionId: id => { ids.push(id); expect(readRecoveryCheckpoint(path)).toMatchObject({ ok: true,
        record: id === "requested" ? { state: "live", session_id: id } : { state: "unbound", candidate_id: id } }); },
      queryFn: scriptedQuery([msg({ type: "system", subtype: "init", session_id: "requested" }),
        msg({ type: "system", subtype: "init", session_id: "rebound" })]) });
    await host.run(); expect(ids).toEqual(["requested", "rebound"]); expect(recovery.failure).toBeUndefined();
    expect(readRecoveryCheckpoint(path)).toEqual({ ok: true, record: { version: 1, state: "unbound", candidate_id: "rebound" } });
  } finally { rmSync(root, { recursive: true, force: true }); }
});


it("stops requested Claude attach after an earlier frame reported the substituted id", async () => {
  const root = mkdtempSync(join(tmpdir(), "kaoiro-claude-recovery-")); const path = join(root, "checkpoint");
  const logs: Envelope[] = []; let continued = false;
  try {
    const recovery = new RecoveryReporter({ ...config, recovery_checkpoint_path: path }, "requested", () => {});
    const host = new AgentHost(config, { onState: () => {}, onLog: e => logs.push(e), recovery,
      queryOptions: { resume: "requested" }, queryFn: makeQueryFn(() => {
        async function* frames(): AsyncGenerator<SDKMessage, void> {
          yield msg({ ...assistant([{ type: "text", text: "before init" }]), session_id: "substituted" });
          yield msg({ type: "system", subtype: "init", session_id: "substituted" });
          continued = true;
          yield assistant([{ type: "text", text: "after rejected init" }]);
        }
        return asQuery(frames());
      }) });
    await host.run();
    expect(readRecoveryCheckpoint(path)).toMatchObject({ ok: true, record: { state: "blocked", reason: "session_binding" } });
    expect(continued).toBe(false);
    expect(JSON.stringify(logs)).not.toContain("after rejected init");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it.each([false,true])("preserves Claude completion for blocked recovery but stops write failure (fatal=%s)", async fatal => {
  const root=mkdtempSync(join(tmpdir(),"kaoiro-claude-confirm-")),path=join(root,"checkpoint");const logs:Envelope[]=[];
  const recovery=new RecoveryReporter({...config,recovery_checkpoint_path:path},undefined,()=>{});
  try {
    const host=new AgentHost(config,{onState:()=>{},onLog:e=>logs.push(e),recovery,
      onSessionId:()=>{if(fatal)mkdirSync(path+".tmp");else recovery.block("watchdog");},
      queryFn:scriptedQuery([msg({type:"system",subtype:"init",session_id:"fresh"}),result("success",{session_id:"fresh",is_error:false,result:"done"})])});
    await host.run();expect(logs.filter(e=>e.type==="result"&&!e.payload.is_error)).toHaveLength(fatal?0:1);
    expect(recovery.failure?.exitCode).toBe(fatal?79:undefined);
    expect(readRecoveryCheckpoint(path)).toMatchObject({ok:true,record:{state:fatal?"unbound":"blocked"}});
  } finally {rmSync(root,{recursive:true,force:true});}
});
