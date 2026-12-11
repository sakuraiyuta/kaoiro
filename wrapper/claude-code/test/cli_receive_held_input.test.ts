import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RECEIVE_HELD_INPUT_TOOL_FQN } from "@kaoiro/agent-common";
import type { Envelope } from "@kaoiro/agent-common";
import type { McpSdkServerConfigWithInstance, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { AgentHost } from "../src/host.js";
import { runClaudeCli } from "../src/cli.js";
import { phoenixLoopback } from "./fixtures/phoenix_loopback.js";
import { NATIVE_CONTINUATIONS_ENV } from "../src/native_continuations_setting.js";

// issue #971: the CLI composition of receive_held_input. The coordinator
// tests pin the claim rules; these pin what only cli.ts decides: which
// batches it excludes as yield candidates, and what the fold does with a
// lease the claim emptied.

beforeEach(() => { vi.stubEnv(NATIVE_CONTINUATIONS_ENV, "0"); });
afterEach(() => { vi.unstubAllEnvs(); });

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

type Options = { hooks: Record<string, Array<{ hooks: Array<(...args: unknown[]) => Promise<unknown>> }>>; mcpServers: Record<string, unknown> };

/** Binds a receive_held_input call to the prompt owner the way the SDK
 *  binds a model tool call; the returned function runs it through the real
 *  SDK MCP server. */
async function bindReceiveHeld(options: Options, promptId: string, toolUseId: string): Promise<() => Promise<Record<string, any>>> {
  const signal = { signal: new AbortController().signal };
  await options.hooks.PreToolUse!.at(-1)!.hooks[0]!({
    hook_event_name: "PreToolUse", session_id: "s", prompt_id: promptId,
    tool_name: RECEIVE_HELD_INPUT_TOOL_FQN, tool_use_id: toolUseId,
  }, toolUseId, signal);
  return async () => {
    const mcp = options.mcpServers.kaoiro as McpSdkServerConfigWithInstance;
    type Transport = Parameters<typeof mcp.instance.connect>[0];
    const responses: Array<Record<string, any>> = [];
    const transport: Transport = { start: async () => {}, close: async () => {},
      send: async message => { responses.push(message as Record<string, any>); } };
    await mcp.instance.connect(transport);
    try {
      transport.onmessage!({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        name: "receive_held_input", arguments: {}, _meta: { "claudecode/toolUseId": toolUseId } } });
      await vi.waitFor(() => expect(responses).toHaveLength(1));
      return JSON.parse(responses[0]!.result.content[0].text) as Record<string, any>;
    } finally { await mcp.instance.close(); }
  };
}

it("leaves a yield candidate queued when the running turn takes held input", async () => {
  const toolStarted = deferred(), yieldQueued = deferred(), released = deferred(), stop = deferred();
  const taken = deferred<Record<string, any>>();
  let host!: AgentHost;
  const wire = await phoenixLoopback(() => ({
    inter_agent_delivery_modes: "v1", inter_agent_delivery_incarnation: "i",
    inter_agent_reply_basis: "v1", work_control: "v1", delivery_policy: "v1",
  }), event => event === "yield_claim" ? { granted: true } : {});
  const input = (seq: number, grant: string) => ({
    version: "0", agent_id: "peer", ts: "T",
    persona: { id: "p", name: "P", sprite_set: "p" },
    type: "inter_agent_message", state: "thinking", delivery_seq: seq,
    payload: { to: "self", conversation_id: `cid-${seq}`, turn_number: 1,
      kind: "inform", body: `INPUT-${seq}`, work: { work_id: "W" },
      delivery_authority: { requested: grant, granted: grant,
        ...(grant === "yield" ? { yield_token: "token", work_id: "W", authority_epoch: 1 } : {}) } },
  });
  const running = runClaudeCli({
    parseCliArgs: () => ({ configPath: "test" }),
    loadConfig: () => ({ agent_id: "self", display_name: "Self",
      persona: { id: "p", name: "P", sprite_set: "p" },
      server_url: wire.url, in_flight_delivery_enabled: true }),
    createHost: (cfg, options) => {
      host = new AgentHost(cfg, { ...options, queryFn: ((args: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) =>
        Object.assign((async function* (): AsyncGenerator<SDKMessage> {
          const iter = args.prompt[Symbol.asyncIterator]();
          const root = (await iter.next()).value!;
          await args.options.hooks.UserPromptSubmit!.at(-1)!.hooks[0]!({
            hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1",
            prompt: root.message.content,
          }, undefined, { signal: new AbortController().signal });
          yield { type: "system", subtype: "init", session_id: "s" } as SDKMessage;
          // The call is running when the yield arrives, so the yield waits
          // for this tool boundary as a candidate.
          const call = await bindReceiveHeld(args.options, "p1", "held-1");
          toolStarted.resolve();
          await yieldQueued.promise;
          taken.resolve(await call());
          await released.promise;
          yield { type: "result", session_id: "s", result_index: 0, subtype: "success", result: "done" } as SDKMessage;
          await stop.promise;
        })(), { interrupt: async () => {}, supportedModels: async () => [] }) as unknown as Query
      ) as never });
      host.probeRateLimits = async () => {};
      return host;
    },
  });
  try {
    await vi.waitFor(() => expect(wire.joins).toBe(1));
    wire.push("delivery_policy", { version: "0", revision: 1, policy: "on" });
    wire.push("persona_prompt", { prompt: "system" });
    wire.push("envelope", input(1, "normal"));
    await toolStarted.promise;
    wire.push("envelope", input(2, "yield"));
    // The yield candidate holds a cut reservation, which closes the fold.
    await vi.waitFor(() => expect(host.canFoldLiveInput()).toBe(false));
    yieldQueued.resolve();
    const body = await taken.promise;
    expect(body.messages).toEqual([]);
    expect(body.not_claimable).toEqual([{ reason: "yield_in_progress", count: 1 }]);
    expect(body.held_remaining).toBe(1);
  } finally {
    toolStarted.resolve(); yieldQueued.resolve(); released.resolve(); stop.resolve();
    host?.close(); await running; await wire.close();
  }
}, 15_000);

function inboundEnvelope(deliverySeq: number, grant?: "early"): Envelope {
  return {
    version: "0", agent_id: "peer.agent", persona: { id: "peer", name: "Peer", sprite_set: "peer" },
    display_name: "Peer", ts: "2026-12-12T00:00:00Z", type: "inter_agent_message", state: "tool_running",
    payload: { to: "self.agent", conversation_id: `c-${deliverySeq}`, turn_number: 1, kind: "inform",
      body: `BODY-${deliverySeq}`,
      ...(grant === undefined ? {} : { delivery_authority: { requested: grant, granted: grant } }) },
    delivery_seq: deliverySeq,
  } as unknown as Envelope;
}

it("does not fold or spend a fold slot on an early lease the running turn took", async () => {
  vi.stubEnv("KAOIRO_CLAUDE_PHASE2_DELIVERY", "1");
  const pushedInputs: string[] = [];
  const secondQueued = deferred(), finished = deferred();
  const taken = deferred<Record<string, any>>();
  const foldsAfterTake: boolean[] = [];
  let linkOptions!: Record<string, any>;
  let host!: AgentHost;
  const rootReady = deferred(), firstPushed = deferred();
  let rootTurns = 0;
  const running = runClaudeCli({
    parseCliArgs: () => ({ configPath: "test" }),
    loadConfig: () => ({ agent_id: "self.agent", persona: { id: "p", name: "P", sprite_set: "p" },
      display_name: "P", server_url: "ws://localhost:4000/wrapper", folds_per_turn: 2 }),
    createServerLink: (_url, _agentId, options) => {
      linkOptions = options as unknown as Record<string, any>;
      options.deliveryPolicy?.acceptJoin({}, options.deliveryPolicy.beginJoin());
      queueMicrotask(() => { linkOptions.onReplyBasisMode("v1"); linkOptions.onPersonaPrompt("system prompt"); });
      return {
        deliveryModes: () => ({ early: "fold", yield: "tool_boundary", stage_reports: true }),
        deliveryIncarnation: () => "inc", deliveryGeneration: () => "gen",
        reportDeliveryStage: () => {}, acknowledgeInterAgentDelivery: () => {},
        retireInterAgentDeliveries: () => true, flushInterAgentRetirements: async () => {},
        sendInterAgent: async () => ({ kind: "accepted", stamp: null }),
        send: () => {}, close: () => {}, currentSessionId: () => null,
        setSessionId: () => {}, reportDisconnectIntent: async () => true,
      } as never;
    },
    createHost: (cfg, options) => {
      host = new AgentHost(cfg, {
        ...options,
        queryFn: (({ prompt, options: sdkOptions }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
          const stream = (async function* (): AsyncGenerator<SDKMessage> {
            const input = prompt[Symbol.asyncIterator]();
            const signal = { signal: new AbortController().signal };
            const submit = (text: string) => sdkOptions.hooks.UserPromptSubmit!.at(-1)!.hooks[0]!({
              hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1", prompt: text,
            }, undefined, signal);
            const root = (await input.next()).value!;
            rootTurns += 1;
            await submit(root.message.content as string);
            yield { type: "system", subtype: "init", session_id: "s" } as SDKMessage;
            rootReady.resolve();
            // The first early delivery folds. Its receipt stays pending until
            // the SDK echoes it, so the second one waits as a fold candidate.
            const first = (await input.next()).value!;
            pushedInputs.push(first.message.content as string);
            firstPushed.resolve();
            await secondQueued.promise;
            taken.resolve(await (await bindReceiveHeld(sdkOptions, "p1", "held-1"))());
            // Echoing the first fold reopens the fold; the CLI re-reads the
            // emptied candidate and must drop it without a push.
            await submit(first.message.content as string);
            foldsAfterTake.push(host.canFoldLiveInput());
            const next = await Promise.race([input.next().then(() => "pushed"),
              new Promise(resolve => setTimeout(() => resolve("none"), 200))]);
            if (next === "pushed") pushedInputs.push("unexpected");
            yield { type: "result", result_index: 0, subtype: "success", session_id: "s", result: "done" } as SDKMessage;
            finished.resolve();
          })();
          return Object.assign(stream, { interrupt: async () => {}, supportedModels: async () => [] }) as unknown as Query;
        }) as never,
      });
      host.probeRateLimits = async () => {};
      return host;
    },
  });
  try {
    await vi.waitFor(() => expect(host).toBeDefined());
    linkOptions.onInterAgentDeliveryStatus({ acked_seq: 0 });
    await linkOptions.onInterAgentMessage(inboundEnvelope(1));
    await rootReady.promise;
    await linkOptions.onInterAgentMessage(inboundEnvelope(2, "early"));
    await firstPushed.promise;
    await linkOptions.onInterAgentMessage(inboundEnvelope(3, "early"));
    // The CLI registers the fold candidate once host.send has queued it.
    await new Promise(resolve => setTimeout(resolve, 50));
    secondQueued.resolve();
    const body = await taken.promise;
    expect(body.messages.map((m: any) => m.conversation_id)).toEqual(["c-3"]);
    await finished.promise;
    expect(pushedInputs).toHaveLength(1);
    expect(pushedInputs[0]).toContain("BODY-2");
    expect(foldsAfterTake).toEqual([true]);
    expect(rootTurns).toBe(1);
  } finally { secondQueued.resolve(); host?.close(); await running; }
}, 15_000);
