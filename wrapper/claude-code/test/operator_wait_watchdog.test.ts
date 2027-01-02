import "../../../scripts/test/fixtures/test-isolation.mjs";
// issue #2265: the turn watchdog does not count the time in which the turn
// waits for the operator. The waits, brokers, host and watchdog are the
// product's; the SDK stream and the clock are not.

import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Options, Query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { PermissionBroker, QuestionBroker } from "@kaoiro/agent-common";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";
import { runClaudeCli } from "../src/cli.js";
import { AgentHost } from "../src/host.js";
import { TurnWatchdog } from "../src/turn_watchdog.js";

const LIMIT = 1_800_000;
const GRACE = 60_000;
const config: WrapperConfig = {
  agent_id: "test.agent", display_name: "P",
  persona: { id: "p", name: "P", sprite_set: "p" },
  server_url: "ws://localhost:4000/wrapper",
};

/** An SDK stream that yields what the test emits. */
function fakeSdk(interrupt: () => Promise<void> = async () => {}) {
  const queue: Array<SDKMessage | Error | null> = [];
  let options!: Options;
  let takeInput: (() => Promise<unknown>) | undefined;
  let wake = (): void => {};
  let resultIndex = 0;
  const put = (item: SDKMessage | Error | null): void => { queue.push(item); wake(); };
  async function* stream(): AsyncGenerator<SDKMessage, void> {
    for (;;) {
      if (queue.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
      const item = queue.shift();
      if (item === undefined) continue;
      if (item === null) return;
      if (item instanceof Error) throw item;
      yield item;
    }
  }
  const interrupts = vi.fn(interrupt);
  return {
    interrupts,
    queryFn: ((args: { prompt: AsyncIterable<unknown>; options: Options }) => {
      options = args.options;
      const input = args.prompt[Symbol.asyncIterator]();
      takeInput = () => input.next();
      return Object.assign(stream(), {
        interrupt: interrupts, supportedModels: async () => [],
      }) as unknown as Query;
    }) as never,
    /** One frame that is output of the SDK and changes nothing else here. */
    output: () => put({ type: "system", subtype: "init", session_id: "s" } as SDKMessage),
    result: () => put({
      type: "result", subtype: "success", result: "done", session_id: "s",
      result_index: resultIndex++,
    } as SDKMessage),
    end: () => put(null),
    fail: (error: Error) => put(error),
    started: () => takeInput !== undefined,
    takeInput: () => takeInput!(),
    wait: (toolName = "Bash", signal = new AbortController().signal) => options.canUseTool!(
      toolName, toolName === "AskUserQuestion" ? { questions: [] } : { command: "x" },
      { signal, toolUseID: "t" } as never),
  };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};
const requestIds = (sent: Envelope[], kind: string): string[] => sent
  .filter((envelope) => envelope.type === `${kind}_request`)
  .map((envelope) => (envelope.payload as { request_id: string }).request_id);

function fixture(options: { timeoutMs?: number; interrupt?: () => Promise<void> } = {}) {
  let now = 0;
  let timer: { at: number; run: () => void } | null = null;
  const sdk = fakeSdk(options.interrupt);
  const sent: Envelope[] = [];
  const log: string[] = [];
  const send = (envelope: Envelope): void => { sent.push(envelope); };
  let host!: AgentHost;
  const permissions = new PermissionBroker({
    config, send, onPendingChange: (pending) => host.setPendingPermission(pending),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  const questions = new QuestionBroker({
    config, send, onPendingChange: (pending) => host.setPendingQuestion(pending),
  });
  const watchdog = new TurnWatchdog({
    settings: { inactivityMs: LIMIT, abortGraceMs: GRACE },
    onWarning: (warning) => log.push(warning.kind),
    requestInterrupt: (token) => host.requestInterruptForTurn(token),
    failStop: (token) => host.failStopTurnForWatchdog(token),
    failStopUnattributed: () => { host.failStopForWatchdogAttributionUnknown(); },
    hasOpenWait: (token) => host.hasOpenWait(token),
    nowMs: () => now,
    setTimer: (run, delayMs) => (timer = { at: now + delayMs, run }),
    clearTimer: (cleared) => { if (timer === cleared) timer = null; },
  });
  const reportWaitEnded = vi.fn((token: string) => watchdog.waitEnded(token));
  host = new AgentHost(config, {
    onState: () => {}, warn: () => {}, queryFn: sdk.queryFn,
    decidePermission: (name, input) => permissions.decide(name, input),
    decideQuestion: (asked) => questions.decide(asked),
    cancelDecision: (kind, id) => kind === "permission"
      ? permissions.resolve({ request_id: id, allow: false })
      : questions.resolve({ request_id: id, cancelled: true, answers: {} }),
    onTurnStart: ({ turnToken }) => watchdog.start(turnToken),
    onTurnProgress: ({ turnToken }) => watchdog.progress(turnToken),
    onTurnWaitEnded: ({ turnToken }) => reportWaitEnded(turnToken),
    onTurnEnd: ({ turnToken }) => watchdog.end(turnToken),
    onHostEnd: () => watchdog.dispose(),
  });
  const running = host.run();
  void running.catch(() => {});
  return {
    host, sdk, log, permissions, questions, reportWaitEnded, running,
    async turn(text = "go") {
      await host.send(text);
      await sdk.takeInput();
      await settle();
    },
    /** Opens a wait; the returned function waits until it has ended. */
    async open(toolName?: string, signal?: AbortSignal) {
      const answer = sdk.wait(toolName, signal);
      await settle();
      return async () => { const decision = await answer; await settle(); return decision; };
    },
    decide: (allow = true) => permissions.resolve({
      request_id: requestIds(sent, "permission")[0]!, allow,
    }),
    reply: (cancelled = false) => questions.resolve({
      request_id: requestIds(sent, "question")[0]!, cancelled, answers: {},
    }),
    /** Runs every timer that is due on the way. */
    advance(ms: number) {
      const end = now + ms;
      for (let due = timer; due !== null && due.at <= end; due = timer) {
        now = due.at;
        timer = null;
        due.run();
      }
      now = end;
    },
    armed: () => timer !== null,
    async close() {
      host.close();
      sdk.end();
      await running.catch(() => {});
    },
  };
}
type Fixture = ReturnType<typeof fixture>;

/** From the end of the last wait on, exactly one full limit. */
function expectFreshCount(f: Fixture): void {
  f.advance(LIMIT - 1);
  expect(f.log).toEqual([]);
  f.advance(1);
  expect(f.log).toEqual(["inactivity_timeout"]);
}

describe("an open wait of the turn", () => {
  let f: Fixture;
  afterEach(() => { vi.useRealTimers(); return f.close(); });

  it.each<[string, string, (f: Fixture, abort: AbortController) => void]>([
    ["an allow", "Bash", (f) => f.decide()],
    ["a deny", "Bash", (f) => f.decide(false)],
    ["a cancel by the SDK, as an interrupt or a yield causes it", "Bash", (_f, abort) => abort.abort()],
    ["the close of the broker", "Bash", (f) => f.permissions.close()],
    ["an answer", "AskUserQuestion", (f) => f.reply()],
    ["a cancelled question", "AskUserQuestion", (f) => f.reply(true)],
  ])("holds the limit off until %s, then a full limit counts", async (_name, tool, end) => {
    f = fixture();
    await f.turn();
    f.advance(1_000);
    const abort = new AbortController();
    const ended = await f.open(tool, abort.signal);
    f.advance(10 * LIMIT + 7);
    expect(f.log).toEqual([]);
    end(f, abort);
    await ended();
    expectFreshCount(f);
  });

  it("holds the limit off until permission_timeout_ms", async () => {
    // The timer of the broker, which is not the one of the watchdog.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    f = fixture({ timeoutMs: 50 });
    await f.turn();
    const ended = await f.open();
    f.advance(3 * LIMIT + 7);
    vi.advanceTimersByTime(49);
    await settle();
    expect(f.reportWaitEnded).not.toHaveBeenCalled();
    expect(f.log).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(await ended()).toMatchObject({ behavior: "deny" });
    expectFreshCount(f);
  });

  it("holds the limit off until the last of two ends", async () => {
    f = fixture();
    await f.turn();
    const permission = await f.open();
    const question = await f.open("AskUserQuestion");
    f.advance(LIMIT + 5);
    f.decide();
    await permission();
    f.advance(3 * LIMIT + 5);
    expect(f.log).toEqual([]);
    f.reply();
    await question();
    expectFreshCount(f);
  });

  it.each<[string, (f: Fixture) => void]>([
    ["the result of the turn", (f) => f.sdk.result()],
    ["the end of the stream", (f) => f.sdk.end()],
    ["a stream that fails, as when the engine dies", (f) => f.sdk.fail(new Error("killed"))],
    ["the close of the host", (f) => { f.host.close(); f.sdk.end(); }],
  ])("leaves no timer after %s", async (_name, end) => {
    f = fixture();
    await f.turn();
    const ended = await f.open();
    f.advance(2 * LIMIT);
    expect(f.armed()).toBe(true);
    end(f);
    expect(await ended()).toMatchObject({ behavior: "deny" });
    expect(f.armed()).toBe(false);
    expect(f.log).toEqual([]);
  });

  it("is not a wait that no turn owns, neither while it is open nor at its end", async () => {
    f = fixture();
    await f.turn();
    f.sdk.result();
    await settle();
    await f.open();
    await f.open();
    await f.turn("next");
    f.advance(LIMIT - 10);
    f.decide();
    await settle();
    expect(f.reportWaitEnded).not.toHaveBeenCalled();
    f.advance(10);
    expect(f.log).toEqual(["inactivity_timeout"]);
  });

  it("holds the limit off even when its end is not reported", async () => {
    f = fixture();
    f.reportWaitEnded.mockImplementation(() => {});
    await f.turn();
    const ended = await f.open();
    f.advance(LIMIT + 5);
    f.decide();
    await ended();
    expect(f.log).toEqual([]);
    f.advance(LIMIT);
    expect(f.log).toEqual(["inactivity_timeout"]);
  });
});

describe("after an interrupt request", () => {
  let f: Fixture;
  afterEach(() => f.close());

  it("a wait that a hung engine never ends holds the limit off no longer", async () => {
    f = fixture();
    await f.turn();
    await f.open();
    f.advance(LIMIT + 5);
    await f.host.interrupt();
    f.advance(LIMIT);
    expect(f.log).toEqual(["inactivity_timeout"]);
    f.advance(GRACE);
    expect(f.log).toEqual(["inactivity_timeout", "abort_grace_expired"]);
  });

  it("a wait that opens after a failed request holds it off again", async () => {
    f = fixture({ interrupt: () => Promise.reject(new Error("refused")) });
    await f.turn();
    await expect(f.host.interrupt()).rejects.toThrow("refused");
    f.sdk.output();
    await settle();
    const ended = await f.open();
    f.advance(2 * LIMIT + 5);
    expect(f.log).toEqual([]);
    f.decide();
    expect(await ended()).toMatchObject({ behavior: "allow" });
    expectFreshCount(f);
  });

  it("a wait that opens once output resumed in the grace holds it off again", async () => {
    f = fixture();
    await f.turn();
    f.advance(LIMIT);
    expect(f.log).toEqual(["inactivity_timeout"]);
    f.sdk.output();
    await settle();
    const ended = await f.open();
    f.advance(2 * LIMIT + 5);
    expect(f.log).toEqual(["inactivity_timeout"]);
    f.decide();
    await ended();
    f.advance(LIMIT - 1);
    expect(f.log).toEqual(["inactivity_timeout"]);
    f.advance(1);
    expect(f.log).toEqual(["inactivity_timeout", "inactivity_timeout"]);
  });

  it("a wait that opens and ends in the grace does not lengthen it", async () => {
    f = fixture();
    await f.turn();
    f.advance(LIMIT);
    const ended = await f.open();
    f.advance(GRACE - 10);
    f.decide();
    await ended();
    expect(f.log).toEqual(["inactivity_timeout"]);
    f.advance(10);
    expect(f.log).toEqual(["inactivity_timeout", "abort_grace_expired"]);
  });
});

it("the CLI gives its watchdog the open waits and their ends", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  // The default clock of the watchdog, which the fake timers do not reach.
  const clock = vi.spyOn(performance, "now").mockImplementation(() => Date.now());
  const sdk = fakeSdk();
  const sent: Envelope[] = [];
  let host!: AgentHost;
  let decide!: (decision: Record<string, unknown>) => void;
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const timeouts = (): number => stderr.mock.calls
    .filter(([line]) => String(line).includes("turn watchdog inactivity timeout")).length;
  try {
    const running = runClaudeCli({
      parseCliArgs: () => ({ configPath: "test" }),
      // A first prompt opens the SDK stream at once and starts no probe.
      loadConfig: () => ({ ...config, initial_prompt: "go" }),
      createServerLink: (_url, _agentId, options) => {
        decide = options.onPermissionDecision as unknown as typeof decide;
        queueMicrotask(() => {
          (options as unknown as { onPersonaPrompt: (p: string) => void }).onPersonaPrompt("p");
        });
        return {
          deliveryModes: () => undefined, close: () => {}, currentSessionId: () => null,
          send: (envelope: Envelope) => { sent.push(envelope); },
        } as never;
      },
      createHost: (hostConfig, options) => (host = new AgentHost(hostConfig, {
        ...options, queryFn: sdk.queryFn,
      })),
    });
    await vi.waitFor(() => expect(sdk.started()).toBe(true));
    await sdk.takeInput();
    await settle();
    vi.advanceTimersByTime(LIMIT - 1_000);
    const answer = sdk.wait();
    await settle();
    vi.advanceTimersByTime(3 * LIMIT);
    expect(timeouts()).toBe(0);
    decide({ request_id: requestIds(sent, "permission")[0]!, allow: true });
    expect(await answer).toMatchObject({ behavior: "allow" });
    await settle();
    vi.advanceTimersByTime(LIMIT - 1);
    expect(timeouts()).toBe(0);
    vi.advanceTimersByTime(1);
    expect(timeouts()).toBe(1);
    host.close();
    sdk.end();
    await running;
  } finally {
    stderr.mockRestore();
    clock.mockRestore();
    vi.useRealTimers();
  }
});
