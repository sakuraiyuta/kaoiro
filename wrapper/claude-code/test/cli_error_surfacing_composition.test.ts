import "../../../scripts/test/fixtures/test-isolation.mjs";
// issue #287, ふじ2 round2 M3: round1's negative control spied
// console.warn/console.error, but neither is AgentHost's actual production
// sink — printLog (cli.ts) writes to process.stdout.write, and #warn
// (host.ts) defaults to process.stderr.write. Worse, host.test.ts's fixture
// replaces onLog with a plain array push, so printLog/link.send are never
// even reached there. A spy on an unused sink passes vacuously regardless
// of a real leak.
//
// This drives the REAL runClaudeCli() entrypoint end to end (real
// AgentHost, real onLog -> printLog + link.send, same pattern as
// cli_resume_composition.test.ts) with a scripted SDK stream carrying a
// token-shaped string, and captures the ACTUAL production sinks: the
// process-level stdout/stderr writes and the envelope actually handed to
// link.send (the wire payload).
//
// vi.spyOn(process.stdout, "write") does not intercept calls in this
// worker environment (measured: a direct write right after spying is never
// recorded) — replace the property directly instead, restoring in
// `finally`.
import { describe, expect, it, vi } from "vitest";
import type {
  Options,
  Query,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { Envelope, InterAgentTool, WrapperConfig } from "@kaoiro/agent-common";
import { runClaudeCli } from "../src/cli.js";
import { AgentHost } from "../src/host.js";
import type { AgentHostOptions } from "../src/host.js";
import unchecked from "./fixtures/claude-cli-2.1.358-unchecked-actions.json" with { type: "json" };

const config: WrapperConfig = {
  agent_id: "self.agent",
  persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P",
  server_url: "ws://localhost:4000/wrapper",
};

type QueryFn = NonNullable<AgentHostOptions["queryFn"]>;

const TOKEN_LIKE =
  "sk-ant-api03-XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";

/** Captures every call to `stream.write` by replacing the method directly
 *  (vi.spyOn does not observe it in this worker environment). Returns the
 *  captured calls and a restore function. */
function captureWrites(stream: NodeJS.WriteStream): {
  calls: unknown[][];
  restore: () => void;
} {
  const original = stream.write.bind(stream);
  const calls: unknown[][] = [];
  stream.write = ((...args: unknown[]) => {
    calls.push(args);
    return true;
  }) as typeof stream.write;
  return {
    calls,
    restore: () => {
      stream.write = original;
    },
  };
}

describe("Claude CLI error surfacing — production sink negative control (issue #287, ふじ2 round2 M3)", () => {
  it("token 風の raw SDK text は process.stdout/stderr にも link.send の wire payload にも現れない", async () => {
    const sent: Envelope[] = [];
    const link = { deliveryModes: () => undefined,
      close: () => {},
      currentSessionId: () => null,
      send: (envelope: Envelope) => {
        sent.push(envelope);
      },
    };

    const queryFn: QueryFn = ((_args: {
      prompt: AsyncIterable<SDKUserMessage>;
      options: Options;
    }) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        // Close out the queued "kick" turn first (same backpressure
        // reasoning as cli_resume_composition.test.ts): AgentHost holds it
        // as #activeTurn until a terminal message arrives.
        yield {
          type: "result",
          subtype: "success",
          result: "kick",
        } as unknown as SDKMessage;
        yield {
          type: "assistant",
          message: { content: [{ type: "text" }] },
          error: "authentication_failed",
        } as unknown as SDKMessage;
        yield {
          type: "result",
          subtype: "success",
          is_error: true,
          result: `Failed to authenticate: ${TOKEN_LIKE}`,
        } as unknown as SDKMessage;
      }
      return Object.assign(gen(), {
        interrupt: async () => {},
      }) as unknown as Query;
    }) as unknown as QueryFn;

    const stdout = captureWrites(process.stdout);
    const stderr = captureWrites(process.stderr);
    try {
      await runClaudeCli({
        parseCliArgs: () => ({
          configPath: "test",
        }),
        loadConfig: () => ({ ...config }),
        createServerLink: (_url, _agentId, options) => {
          queueMicrotask(() => options.onPersonaPrompt?.("system prompt"));
          return link as never;
        },
        createHost: (cfg, options) => {
          const host = new AgentHost(cfg, { ...options, queryFn });
          // cli.ts sets deferQueryUntilFirstInput when no CLI prompt
          // argument is given (our test config); run() blocks on
          // #waitForFirstInput until something is queued.
          void host.send("kick");
          return host;
        },
      });
    } finally {
      stdout.restore();
      stderr.restore();
    }

    // Sanity: printLog's own result-line format (`-> `, cli.ts:144) must
    // have actually run -- a bare `stdout.calls.length > 0` check is NOT
    // enough here (self-review round1 finding): host.send("kick") fires
    // onState -> printState independently (cli.ts:126-133, also
    // process.stdout.write), so stdout activity alone does not prove
    // onLog/printLog specifically ran, and a wiring regression that broke
    // onLog entirely would still pass a length-only check.
    const printedResultLine = stdout.calls.find((call) =>
      String(call[0]).includes(" -> "),
    );
    expect(printedResultLine).toBeDefined();
    for (const call of stdout.calls) {
      expect(String(call[0])).not.toContain(TOKEN_LIKE);
    }
    for (const call of stderr.calls) {
      expect(String(call[0])).not.toContain(TOKEN_LIKE);
    }
    const resultEnvelope = sent.find(
      (e) =>
        e.type === "result" && (e.payload as { is_error?: unknown })?.is_error,
    );
    expect(resultEnvelope).toBeDefined();
    expect(JSON.stringify(resultEnvelope?.payload)).not.toContain(TOKEN_LIKE);
  });
});

const UNCHECKED = { reason: "completed", errorClass: "auto_mode_unchecked", code: "auto_mode_unchecked",
  summary: "返事は最後まで終わりましたが、auto mode が確認できなかった操作は実行されていません。何が済んだかをこのエージェントに聞き、必要なら残りを改めて頼んでください。" } as const;

it.each([
  { ...UNCHECKED, raw: unchecked.once },
  { ...UNCHECKED, raw: unchecked.several, replied: true },
  // An SDK class of the same name is not the wrapper's own finding.
  { reason: "api_error", errorClass: "auto_mode_unchecked", code: "api_error", summary: "APIエラーが発生しました。" },
  { reason: "blocking_limit", errorClass: "invalid_request", code: "context_overflow", summary: "コンテキストの上限に達しました。" },
  { reason: "api_error", errorClass: "rate_limit", code: "rate_limit", summary: "レート制限に達しました。" },
  { reason: "api_error", errorClass: "rate_limit", code: "rate_limit",
    summary: "レート制限に達しました。", inboundNotice: true },
] as const)("$code failure after peer input (notice=$inboundNotice, replied=$replied)", async scenario => {
  vi.stubEnv("KAOIRO_CLAUDE_NATIVE_CONTINUATIONS", "0");
  let linkOptions!: Record<string, any>;
  const sent: Envelope[] = [];
  const notices: Envelope[] = [];
  const prompts: string[] = [];
  let tool!: InterAgentTool;
  let turnToken!: string;
  const stderr = captureWrites(process.stderr);
  const queryFn: QueryFn = ((args: { prompt: AsyncIterable<SDKUserMessage>; options: any }) => {
    async function* gen(): AsyncGenerator<SDKMessage, void> {
      const input = args.prompt[Symbol.asyncIterator]();
      const root = (await input.next()).value!;
      prompts.push(root.message.content as string);
      await args.options.hooks.UserPromptSubmit.at(-1).hooks[0]({ hook_event_name: "UserPromptSubmit",
        session_id: "s", prompt_id: "p", prompt: root.message.content as string }, undefined, { signal: new AbortController().signal });
      yield { type: "system", subtype: "init", session_id: "s" } as SDKMessage;
      if ("replied" in scenario) await tool.invoke({ to: "peer", conversation_id: "c1", kind: "response", body: "reply" },
        { origin: { token: turnToken } });
      if ("raw" in scenario) {
        yield { type: "assistant", message: { content: [{ type: "text", text: "REPLY TEXT" }] } } as unknown as SDKMessage;
        yield { ...scenario.raw, result_index: 0, session_id: "s" } as unknown as SDKMessage;
        return;
      }
      yield { type: "assistant", message: { content: [] }, error: scenario.errorClass } as unknown as SDKMessage;
      yield { type: "result", subtype: "success", is_error: true, result_index: 0, session_id: "s",
        terminal_reason: scenario.reason, result: "private content" } as SDKMessage;
    }
    return Object.assign(gen(), { interrupt: async () => {}, supportedModels: async () => [] }) as unknown as Query;
  }) as QueryFn;
  let host!: AgentHost;
  const running = runClaudeCli({
    parseCliArgs: () => ({ configPath: "test" }),
    loadConfig: () => ({ ...config }),
    createServerLink: (_url, _agentId, options) => {
      linkOptions = options as unknown as Record<string, any>;
      queueMicrotask(() => { linkOptions.onReplyBasisMode("v1"); linkOptions.onPersonaPrompt("system prompt"); });
      return { deliveryModes: () => undefined, close: () => {}, currentSessionId: () => null, setSessionId: () => {},
        send: (e: Envelope) => sent.push(e), sendInterAgent: async (e: Envelope) => { notices.push(e); return { kind: "accepted", stamp: null }; },
        acknowledgeInterAgentDelivery: () => {}, retireInterAgentDeliveries: () => true,
        flushInterAgentRetirements: async () => {}, reportDisconnectIntent: async () => true } as never;
    },
    buildMcpServer: interAgent => { tool = interAgent; return {} as never; },
    createHost: (cfg, options) => { host = new AgentHost(cfg, { ...options, queryFn,
      onTurnStart: turn => { turnToken = turn.turnToken; options.onTurnStart?.(turn); } }); host.probeRateLimits = async () => {}; return host; },
  });
  try {
    await vi.waitFor(() => expect(host).toBeDefined());
    linkOptions.onInterAgentDeliveryStatus({ acked_seq: 0 });
    await linkOptions.onInterAgentMessage({ version: "0", agent_id: "peer", persona: config.persona, display_name: "Peer",
      ts: "T", type: "inter_agent_message", state: "thinking", delivery_seq: 1,
      payload: { to: config.agent_id, conversation_id: "c1", turn_number: 1,
        ...("inboundNotice" in scenario ? {
          kind: "inform", notice_type: "turn_failure",
          body: "peer error (rate_limit): the peer hit a rate limit",
          error: { code: "rate_limit", message: "the peer hit a rate limit" },
        } : { kind: "request", body: "hello" }),
      } });
    await running;
    if ("inboundNotice" in scenario) {
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("peer-error(rate_limit)");
      expect(notices).toEqual([]);
    } else if ("replied" in scenario) {
      expect(notices.map(e => e.payload)).toEqual([expect.objectContaining({ kind: "response", body: "reply" })]);
    } else {
      await vi.waitFor(() => expect(notices).toContainEqual(expect.objectContaining({
        payload: expect.objectContaining({ conversation_id: "c1", error: expect.objectContaining({ code: scenario.code }) }),
      })));
    }
    expect(sent.find(e => e.type === "result")?.payload).toMatchObject({ error_code: scenario.errorClass, error_summary: scenario.summary });
    expect(stderr.calls.some(call => String(call[0]).includes(`"terminal_reason":"${scenario.reason}","assistant_error_class":"${scenario.errorClass}"`))).toBe(true);
    if (scenario.code === "rate_limit" && !("inboundNotice" in scenario)) {
      const notice = notices.find(e => e.payload.conversation_id === "c1")!;
      expect(notice.payload.error).not.toHaveProperty("reset_delay_seconds");
    }
    expect(JSON.stringify(stderr.calls)).not.toContain("private content");
    if ("raw" in scenario) {
      if (!("replied" in scenario)) expect(notices.map(e => e.payload.error)).toEqual([{ code: scenario.code,
        message: "the peer's turn ran to its end, but auto mode could not check some of its tool calls, so those calls did not run" }]);
      const states = sent.filter(e => e.type === "state_change").map(e => e.state);
      expect(states).toContain("error");
      expect(states).not.toContain("done");
      const shown = JSON.stringify([notices, sent.filter(e => e.type === "result")]);
      for (const text of ["REPLY TEXT", "COMMAND TEXT", "Bash"]) expect(shown).not.toContain(text);
    }
  } finally { host?.close(); await running; stderr.restore(); vi.unstubAllEnvs(); }
}, 10_000);
