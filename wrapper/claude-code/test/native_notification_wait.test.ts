import "../../../scripts/test/fixtures/test-isolation.mjs";
// issue #2294: with native continuations, the next input waits for the
// notification turn the CLI is about to open. Frame order copies CLI 2.1.358.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpSdkServerConfigWithInstance, Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { INTER_AGENT_TOOL_FQN, type Envelope, type WrapperConfig } from "@kaoiro/agent-common";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runClaudeCli } from "../src/cli.js";
import { AgentHost } from "../src/host.js";
import { NativeTranscriptReader } from "../src/native_transcript.js";

const config: WrapperConfig = {
  agent_id: "test.agent", persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P",
  server_url: "ws://localhost:4000/wrapper",
};
const note = (...ids: string[]): string => ids.map(id =>
  `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>tool-${id}</tool-use-id>\n<output-file>/tmp/${id}</output-file>\n` +
  `<status>completed</status>\n<summary>${id}</summary>\n</task-notification>`).join("\n");

/** A synthetic SDK that reads input eagerly, as the CLI does. */
async function open(native = true) {
  const inputs: string[] = [], starts: string[] = [], frames: SDKMessage[] = [];
  let wake = (): void => {}, hooks!: NonNullable<Options["hooks"]>, index = 0;
  const host = new AgentHost(config, {
    onState: () => {}, warn: () => {}, nativeContinuations: native,
    onTurnStart: ({ kind }) => { starts.push(kind ?? "wrapper_input"); },
    queryFn: (({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
      hooks = options.hooks!;
      void (async () => { for await (const input of prompt) inputs.push(input.message.content as string); })();
      const stream = (async function* () {
        while (true) {
          while (frames.length > 0) yield frames.shift()!;
          await new Promise<void>(resolve => { wake = resolve; });
        }
      })();
      return Object.assign(stream, { interrupt: async () => {}, supportedModels: async () => [] }) as unknown as Query;
    }) as never,
  });
  const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  const frame = async (shape: Record<string, unknown>) => {
    frames.push({ session_id: "s", ...shape } as unknown as SDKMessage); wake(); await settle();
  };
  const sdk = {
    host, inputs, starts, settle, frame,
    start: (id: string, background = true, run = `run-${id}`) => frame({ type: "system", subtype: "task_started", task_id: id, run_id: run,
      tool_use_id: `tool-${id}`, task_type: "local_bash", is_backgrounded: background, description: id }),
    done: (id: string, run = `run-${id}`) => frame({ type: "system", subtype: "task_notification", task_id: id, run_id: run,
      tool_use_id: `tool-${id}`, status: "completed", output_file: `/tmp/${id}`, summary: id }),
    result: (notification = false) => frame({ type: "result", subtype: "success", result: "ok", result_index: index++,
      ...(notification ? { origin: { kind: "task-notification" } } : {}) }),
    hook: (prompt_id: string, prompt: string, signal = new AbortController().signal) =>
      hooks.UserPromptSubmit!.at(-1)!.hooks[0]!({ hook_event_name: "UserPromptSubmit", session_id: "s", transcript_path: "/tmp/none",
        prompt_id, prompt } as never, undefined, { signal }),
    send: async (text: string) => { void host.send(text); await settle(); },
  };
  void host.run("launch");
  await settle();
  await sdk.hook("p1", "launch");
  await frame({ type: "system", subtype: "init" });
  return sdk;
}

/** Each capture of a notification prompt waits for its own release. */
function holdReads(): Map<string, () => void> {
  const reads = new Map<string, () => void>();
  vi.spyOn(NativeTranscriptReader.prototype, "capture").mockImplementation(promptId => promptId.startsWith("n")
    ? new Promise(resolve => { reads.set(promptId, () => resolve(undefined)); }) : Promise.resolve(undefined));
  return reads;
}

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("the next input and a notification turn, native continuations", () => {
  it.each(["completion first", "input first"])("waits for the notification turn (%s)", async order => {
    const sdk = await open();
    await sdk.start("a");
    if (order === "input first") await sdk.send("next");
    await sdk.done("a");
    if (order === "completion first") await sdk.send("next");
    await sdk.settle(60_000); // the old turn runs on
    await sdk.result();
    await sdk.settle(999);
    expect(sdk.inputs).toEqual(["launch"]);
    await sdk.hook("n1", note("a"));
    await sdk.settle(60_000);
    expect(sdk.inputs).toEqual(["launch"]);
    await sdk.result(true);
    expect(sdk.inputs).toEqual(["launch", "next"]);
    await sdk.hook("p2", "next"); await sdk.result();
    expect(sdk.host.state).toBe("waiting_input");
  });

  it("does not wait once the notification folded into the old turn", async () => {
    const sdk = await open();
    await sdk.start("a"); await sdk.done("a"); await sdk.send("next");
    await sdk.hook("p1", note("a"));
    await sdk.result();
    expect(sdk.inputs).toEqual(["launch", "next"]);
  });

  it.each([{ native: true, limit: 1_000 }, { native: false, limit: 10_000 }])("gives up after $limit ms without a hook", async ({ native, limit }) => {
    const sdk = await open(native);
    await sdk.start("a"); await sdk.done("a"); await sdk.send("next"); await sdk.result();
    await sdk.settle(limit - 1);
    expect(sdk.inputs).toEqual(["launch"]);
    await sdk.settle(1);
    expect(sdk.inputs).toEqual(["launch", "next"]);
  });

  it.each(["a foreground Bash", "an earlier run"])("does not wait for %s", async kind => {
    const sdk = await open();
    await sdk.start("a", kind !== "a foreground Bash");
    if (kind === "an earlier run") await sdk.start("a", true, "run-b");
    await sdk.done("a"); await sdk.send("next"); await sdk.result();
    expect(sdk.inputs).toEqual(["launch", "next"]);
  });

  it("gives each new completion its own second", async () => {
    const sdk = await open();
    await sdk.start("a"); await sdk.start("b"); await sdk.done("a"); await sdk.send("next"); await sdk.result();
    await sdk.settle(600); await sdk.done("b"); await sdk.settle(999);
    expect(sdk.inputs).toEqual(["launch"]);
    await sdk.settle(1);
    expect(sdk.inputs).toEqual(["launch", "next"]);
  });

  it("stops the clocks under a root that no hook announced", async () => {
    const sdk = await open();
    await sdk.start("a"); await sdk.done("a"); await sdk.send("next"); await sdk.result();
    await sdk.frame({ type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "x" }] } });
    await sdk.settle(60_000);
    await sdk.result();
    await sdk.settle(999);
    expect(sdk.inputs).toEqual(["launch"]);
    await sdk.settle(1);
    expect(sdk.inputs).toEqual(["launch", "next"]);
  });

  it.each(["before", "after"])("keeps waiting while the hook reads, with the old result %s it", async place => {
    const reads = holdReads(), sdk = await open();
    await sdk.start("a"); await sdk.start("b"); await sdk.done("a"); await sdk.send("next");
    if (place === "before") await sdk.result();
    const hook = sdk.hook("n1", note("a")); await sdk.settle();
    if (place === "after") await sdk.result();
    await sdk.settle(1_500);
    await sdk.done("b"); // a new completion must not start the clocks either
    await sdk.settle(5_000);
    expect(sdk.inputs).toEqual(["launch"]);
    reads.get("n1")!(); await hook;
    await sdk.settle(1_500); // the clock of b stands still under this root
    await sdk.result(true);
    await sdk.settle(999);
    expect(sdk.inputs).toEqual(["launch"]);
    await sdk.settle(1);
    expect(sdk.inputs).toEqual(["launch", "next"]);
    expect(sdk.host.state).not.toBe("error");
  });

  it("keeps waiting while a second hook reads, past a foreign root and the first hook's end", async () => {
    const reads = holdReads(), sdk = await open();
    await sdk.start("a"); await sdk.start("b"); await sdk.done("a"); await sdk.done("b"); await sdk.send("next"); await sdk.result();
    const first = sdk.hook("n1", note("a")); await sdk.settle();
    const second = sdk.hook("n2", note("b")); await sdk.settle();
    reads.get("n1")!(); await first;
    await sdk.result(true);
    await sdk.settle(5_000);
    expect(sdk.inputs).toEqual(["launch"]);
    reads.get("n2")!(); await second;
    await sdk.result(true);
    expect(sdk.inputs).toEqual(["launch", "next"]);
  });

  it("gives up on a hook that never returns, which then holds no other completion", async () => {
    const reads = holdReads(), sdk = await open();
    await sdk.start("a"); await sdk.done("a"); await sdk.send("next"); await sdk.result();
    void sdk.hook("n1", note("a")); await sdk.settle();
    await sdk.settle(11_999);
    expect(sdk.inputs).toEqual(["launch"]);
    await sdk.settle(1);
    expect(sdk.inputs).toEqual(["launch", "next"]);
    await sdk.hook("p2", "next"); await sdk.start("b"); await sdk.done("b"); await sdk.send("later"); await sdk.result();
    await sdk.settle(1_000);
    expect(sdk.inputs).toEqual(["launch", "next", "later"]);
    expect(reads.size).toBe(1);
  });

  it("gives up on an aborted hook, whose late return opens no interval", async () => {
    const reads = holdReads(), sdk = await open(), controller = new AbortController();
    await sdk.start("a"); await sdk.done("a"); await sdk.send("next"); await sdk.result();
    const hook = sdk.hook("n1", note("a"), controller.signal); await sdk.settle();
    controller.abort();
    await sdk.settle(1_000);
    expect(sdk.inputs).toEqual(["launch", "next"]);
    await sdk.hook("p2", "next"); await sdk.result();
    reads.get("n1")!(); await hook;
    await sdk.send("later");
    expect(sdk.inputs).toEqual(["launch", "next", "later"]);
  });

  it("opens no interval for a hook whose session was replaced", async () => {
    const reads = holdReads(), sdk = await open();
    await sdk.start("a"); await sdk.done("a"); await sdk.result();
    const hook = sdk.hook("n1", note("a")); await sdk.settle();
    await sdk.frame({ type: "system", subtype: "init", session_id: "s2" });
    reads.get("n1")!(); await hook;
    await sdk.send("next");
    expect(sdk.inputs).toEqual(["launch", "next"]);
  });

  it("does not let a hook drop a newer run of the same task", async () => {
    const reads = holdReads(), sdk = await open();
    await sdk.start("a"); await sdk.done("a"); await sdk.send("next"); await sdk.result();
    const hook = sdk.hook("n1", note("a")); await sdk.settle();
    await sdk.start("a", true, "run-b"); await sdk.done("a", "run-b");
    reads.get("n1")!(); await hook;
    await sdk.result(true);
    await sdk.settle(999);
    expect(sdk.inputs).toEqual(["launch"]);
    await sdk.settle(1);
    expect(sdk.inputs).toEqual(["launch", "next"]);
  });

  it("ends the wait 1 s after an interrupt aborts the hook", async () => {
    const reads = holdReads(), sdk = await open(), controller = new AbortController();
    await sdk.start("a"); await sdk.done("a"); await sdk.send("next"); await sdk.result();
    const hook = sdk.hook("n1", note("a"), controller.signal); await sdk.settle();
    void sdk.host.interrupt(); controller.abort();
    await sdk.settle(1_000);
    expect(sdk.inputs).toEqual(["launch", "next"]);
    reads.get("n1")!(); await hook;
  });

  it.each(["result first", "return first"])("keeps the wait for B when the hook of A is aborted (%s)", async order => {
    const reads = holdReads(), sdk = await open(), controller = new AbortController();
    await sdk.start("a"); await sdk.start("b"); await sdk.done("a"); await sdk.done("b"); await sdk.send("next"); await sdk.result();
    const hook = sdk.hook("n1", note("a"), controller.signal); await sdk.settle();
    controller.abort();
    if (order === "result first") await sdk.result(true);
    reads.get("n1")!(); await hook;
    if (order === "return first") await sdk.result(true);
    await sdk.settle(900);
    expect(sdk.inputs).toEqual(["launch"]);
    const second = sdk.hook("n2", note("b")); await sdk.settle();
    reads.get("n2")!(); await second;
    await sdk.settle(5_000);
    expect(sdk.inputs).toEqual(["launch"]);
    await sdk.result(true);
    await sdk.settle(1_000); // A never started, so its second still runs
    expect(sdk.inputs).toEqual(["launch", "next"]);
  });

  it("does not extend the whole wait for a later hook", async () => {
    holdReads(); const sdk = await open();
    await sdk.start("a"); await sdk.start("b"); await sdk.done("a"); await sdk.done("b"); await sdk.send("next"); await sdk.result();
    await sdk.settle(999);
    void sdk.hook("n1", note("a")); await sdk.settle(9_000);
    void sdk.hook("n2", note("b")); await sdk.settle(2_000);
    expect(sdk.inputs).toEqual(["launch"]);
    await sdk.settle(1);
    expect(sdk.inputs).toEqual(["launch", "next"]);
  });

  it("still waits for the last of 70 completions", async () => {
    const sdk = await open(), ids = Array.from({ length: 70 }, (_, index) => `t${index}`);
    for (const id of ids) await sdk.start(id);
    for (const id of ids) await sdk.done(id);
    await sdk.send("next");
    await sdk.hook("p1", note(...ids.slice(0, 69)));
    await sdk.result();
    await sdk.settle(999);
    expect(sdk.inputs).toEqual(["launch"]);
  });
});

describe("without native continuations", () => {
  it("keeps the clock of B running through the turn of A, past a new completion", async () => {
    const sdk = await open(false);
    await sdk.start("a"); await sdk.start("b"); await sdk.start("c"); await sdk.done("a"); await sdk.done("b"); await sdk.result();
    await sdk.hook("n1", note("a"), AbortSignal.abort()); // not looked at in this mode
    await sdk.done("c");
    await sdk.settle(10_000);
    await sdk.result(true);
    await sdk.hook("n2", note("b"));
    expect(sdk.starts).toEqual(["wrapper_input", "sdk_notification"]);
  });
});

describe("the reply right while an input waits", () => {
  it("refuses a send from an unproved notification turn and answers the waiting peer", async () => {
    vi.useRealTimers();
    const dir = await mkdtemp(join(tmpdir(), "kaoiro-2294-")), path = join(dir, "native.jsonl");
    const inputs: string[] = [], starts: string[] = [], sent: Envelope[] = [], sends: Array<Record<string, any>> = [], stops: unknown[] = [];
    let host!: AgentHost, link!: Record<string, any>, index = 0, next = (): void => {}, queued = (): void => {}, finish = (): void => {};
    const bQueued = new Promise<void>(resolve => { queued = resolve; }), finished = new Promise<void>(resolve => { finish = resolve; });
    const queryFn = (({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
      void (async () => { for await (const input of prompt) { inputs.push(input.message.content as string); next(); } })();
      const input = async (count: number) => { while (inputs.length < count) await new Promise<void>(resolve => { next = resolve; }); return inputs[count - 1]!; };
      const signal = { signal: new AbortController().signal };
      const fire = (name: "UserPromptSubmit" | "PreToolUse", shape: Record<string, unknown>, id?: string) =>
        options.hooks![name]!.at(-1)!.hooks[0]!({ hook_event_name: name, session_id: "s", transcript_path: path, cwd: dir, ...shape } as never, id, signal);
      const send = async (prompt_id: string, conversation_id: string) => {
        const id = `send-${prompt_id}`;
        await fire("PreToolUse", { prompt_id, tool_name: INTER_AGENT_TOOL_FQN, tool_use_id: id, tool_input: {} }, id);
        const count = sends.length;
        transport.onmessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send_to_agent",
          arguments: { to: "peer", conversation_id, kind: "response", body: "reply" }, _meta: { "claudecode/toolUseId": id } } });
        await vi.waitFor(() => expect(sends).toHaveLength(count + 1), 10_000);
      };
      const frame = (shape: Record<string, unknown>) => ({ session_id: "s", ...shape }) as unknown as SDKMessage;
      const task = { task_id: "a", run_id: "run-a", tool_use_id: "tool-a" };
      const result = (extra = {}) => frame({ type: "result", subtype: "success", result: "ok", result_index: index++, ...extra });
      const transport: any = { start: async () => {}, close: async () => {}, send: async (message: any) => { sends.push(message.result); } };
      return Object.assign((async function* () {
        await (options.mcpServers!.kaoiro as McpSdkServerConfigWithInstance).instance.connect(transport);
        await fire("UserPromptSubmit", { prompt_id: "pa", prompt: await input(1) });
        yield frame({ type: "system", subtype: "init" });
        yield frame({ type: "system", subtype: "task_started", ...task, task_type: "local_bash", is_backgrounded: true, description: "a" });
        yield frame({ type: "system", subtype: "task_notification", ...task, status: "completed", output_file: "/tmp/a", summary: "a" });
        await bQueued;
        yield result();
        // The transcript shows an opener that the CLI did not write for a task.
        await writeFile(path, `${JSON.stringify({ type: "user", uuid: "u", sessionId: "s", promptId: "n", isSidechain: false,
          turnPosition: { promptIndex: 0 }, promptSource: "sdk", message: { role: "user", content: note("a") } })}\n`);
        await fire("UserPromptSubmit", { prompt_id: "n", prompt: note("a") });
        await send("n", "from-a");
        expect(inputs).toHaveLength(1);
        yield result({ origin: { kind: "task-notification" } });
        await fire("UserPromptSubmit", { prompt_id: "pb", prompt: await input(2) });
        await send("pb", "from-b");
        yield result();
        finish();
      })(), { interrupt: async () => {}, supportedModels: async () => [] }) as unknown as Query;
    }) as never;
    const running = runClaudeCli({
      parseCliArgs: () => ({ configPath: "test" }), loadConfig: () => ({ ...config }),
      createServerLink: (_url, _id, options) => {
        link = options as unknown as Record<string, any>;
        queueMicrotask(() => { link.onReplyBasisMode("v1"); link.onPersonaPrompt("system prompt"); });
        return { deliveryModes: () => undefined, close() {}, send() {}, currentSessionId: () => null, setSessionId() {}, reportSessionLifecycle() {},
          reportDisconnectIntent: async () => true, acknowledgeInterAgentDelivery() {}, flushInterAgentRetirements: async () => {}, retireInterAgentDeliveries: () => true,
          sendInterAgent: async (envelope: Envelope) => { sent.push(envelope); return { kind: "accepted", stamp: null }; } } as never;
      },
      createHost: (cfg, options) => {
        host = new AgentHost(cfg, { ...options, queryFn,
          onTurnStart: info => { starts.push(info.kind ?? "wrapper_input"); options.onTurnStart?.(info); },
          onAdmissionFailStop: info => { stops.push(info); options.onAdmissionFailStop?.(info); } });
        host.probeRateLimits = async () => {};
        return host;
      },
    });
    const peer = (seq: number, conversation_id: string) => link.onInterAgentMessage({ version: "0", agent_id: "peer", persona: config.persona,
      display_name: "Peer", ts: "2027-01-02T00:00:00Z", type: "inter_agent_message", state: "thinking", delivery_seq: seq,
      payload: { to: config.agent_id, conversation_id, turn_number: 1, kind: "request", body: conversation_id, meta: { done: false, propose_next: "" } } });
    try {
      await vi.waitFor(() => expect(host).toBeDefined());
      link.onInterAgentDeliveryStatus?.({ acked_seq: 0 });
      await peer(1, "from-a"); await peer(2, "from-b"); queued();
      await finished;
    } finally { host?.close(); await running; await rm(dir, { recursive: true, force: true }); }
    // The legacy matcher would open a turn for the notification.
    expect(starts).toEqual(["wrapper_input", "wrapper_input"]);
    expect(sends.map(({ isError }) => isError === true)).toEqual([true, false]);
    expect(sends[0]!.content[0].text).toContain("unbound_tool_call");
    expect(sent.map(({ payload }) => (payload as any).conversation_id)).toEqual(["from-b"]);
    expect(stops).toEqual([]);
  }, 20_000);
});
