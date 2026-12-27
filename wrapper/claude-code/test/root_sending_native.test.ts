import "../../../scripts/test/fixtures/test-isolation.mjs";
// issue #1564, native cases. The real AgentHost, the real SDK query() and its
// bundled CLI run through runClaudeCli (the production composition entry);
// only the Anthropic API and the server link are loopback fixtures. The raw
// SDK frames are recorded by a forward-only observer around query(), so what
// the CLI really sent (init, results with their origin) is asserted apart
// from the states the host derived from it.
import { createServer, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";
import { AgentHost } from "../src/host.js";
import { runClaudeCli } from "../src/cli.js";
import { readRequestBody } from "./fixtures/read_request_body.js";

type Entry =
  | { src: "state"; state: string }
  | { src: "frame"; type: string; subtype?: string | undefined; origin?: string | undefined; version?: string | undefined; session?: string | undefined; index?: number | undefined }
  | { src: "turn-start" }
  | { src: "provider"; event: "request" | "held" | "released"; marker: string }
  | { src: "hook"; promptId: string; peer: boolean };

const sdkVersion = JSON.parse(readFileSync(join(dirname(createRequire(import.meta.url)
  .resolve("@anthropic-ai/claude-agent-sdk")), "package.json"), "utf8")) as { claudeCodeVersion: string };
const until = async (ready: () => boolean, ms: number, what: () => string): Promise<void> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (ready()) return; await delay(25); }
  if (!ready()) throw new Error(`timeout: ${what()}`);
};
const lastUserText = (messages: Array<{ role: string; content: unknown }>): string => {
  const last = [...messages].reverse().find(m => m.role === "user");
  return typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
};

/** Loopback Anthropic API. `hold` names a marker whose response waits for `release`. */
async function provider(log: Entry[], markers: string[], tools: Array<{ when: string; name: string; input: Record<string, unknown> }> = []) {
  interface Gate { response: ServerResponse | undefined; open: boolean; model: string }
  const gates = new Map<string, Gate>(markers.map(m => [m, { response: undefined, open: false, model: "claude" }]));
  let calls = 0;
  const toolSse = (response: ServerResponse, model: string, tool: { name: string; input: Record<string, unknown> }): void => {
    const emit = (event: string, data: unknown) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    response.writeHead(200, { "content-type": "text/event-stream" });
    emit("message_start", { type: "message_start", message: { id: `msg_1564_${calls}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
    emit("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_1564_${calls}`, name: tool.name, input: {} } });
    emit("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } });
    emit("content_block_stop", { type: "content_block_stop", index: 0 });
    emit("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 2 } });
    emit("message_stop", { type: "message_stop" });
    response.end();
  };
  const sse = (response: ServerResponse, model: string): void => {
    const emit = (event: string, data: unknown) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    response.writeHead(200, { "content-type": "text/event-stream" });
    emit("message_start", { type: "message_start", message: { id: "msg_1564", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
    emit("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    emit("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "DONE" } });
    emit("content_block_stop", { type: "content_block_stop", index: 0 });
    emit("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } });
    emit("message_stop", { type: "message_stop" });
    response.end();
  };
  const server = createServer(async (request, response) => {
    const raw = await readRequestBody(request); if (raw === undefined) return;
    if (!request.url?.startsWith("/v1/messages") || request.url.includes("count_tokens")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(request.url?.includes("count_tokens") ? '{"input_tokens":10}' : "{}"); return;
    }
    const body = JSON.parse(raw) as { model: string; messages: Array<{ role: string; content: unknown }> };
    const text = lastUserText(body.messages);
    calls++;
    const tool = tools.find(t => text.includes(t.when));
    if (tool !== undefined) { toolSse(response, body.model, tool); return; }
    const marker = markers.find(m => text.includes(m));
    if (marker === undefined) { sse(response, body.model); return; }
    log.push({ src: "provider", event: "request", marker });
    const gate = gates.get(marker)!;
    if (gate.open) { sse(response, body.model); return; }
    gate.response = response; gate.model = body.model;
    log.push({ src: "provider", event: "held", marker });
    response.once("close", () => { gate.response = undefined; });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("No provider port");
  return {
    port: address.port,
    release(marker: string) {
      const gate = gates.get(marker)!; gate.open = true;
      log.push({ src: "provider", event: "released", marker });
      if (gate.response) { sse(gate.response, gate.model); gate.response = undefined; }
    },
    async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}

interface Run { host: AgentHost; running: Promise<void>; log: Entry[]; close: () => Promise<void>; }

/** One production-composition run: runClaudeCli, a recording observer around query(), a stub server link. */
function startRun(options: { root: string; port: number; log: Entry[]; prompt: string; resume?: string; recordHooks?: boolean; allowedTools?: string[]; questions?: string[] }): Run {
  const { root, port, log } = options;
  // runClaudeCli takes its SIGTERM handler back but never its SIGINT one, so a second
  // run in this process would stack a handler that closes an already finished host.
  const signals = ["SIGINT", "SIGTERM"] as const;
  const listenersBefore = signals.map(name => process.listeners(name));
  const env: Record<string, string> = Object.fromEntries(Object.keys(process.env).map(key => [key, ""]));
  Object.assign(env, { PATH: process.env.PATH ?? "", HOME: root, TMPDIR: root, CLAUDE_CONFIG_DIR: join(root, "config"),
    ANTHROPIC_API_KEY: "placeholder", ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_MAX_RETRIES: "0" });
  const config: WrapperConfig = { agent_id: "test.native1564", persona: { id: "p", name: "P", sprite_set: "p" },
    display_name: "P", server_url: "ws://unused", model: "haiku", ...(options.resume ? { resume_session_id: options.resume } : {}) };
  let host: AgentHost | undefined;
  const running = runClaudeCli({
    parseCliArgs: () => ({ configPath: "test" }),
    loadConfig: () => ({ initial_prompt: options.prompt, ...config, ...(options.allowedTools ? { allowed_tools: options.allowedTools } : {}) }),
    createServerLink: (_url, _id, linkOptions) => {
      queueMicrotask(() => linkOptions.onPersonaPrompt?.("Native regression test"));
      let kept: unknown = null;
      const id = "ed9db22f-1413-43ad-b11d-fb9ed8c5a116";
      return {
        operatorQuestionsAvailable: () => !!options.questions && linkOptions.operatorQuestions === "v1",
        requestOperatorQuestion: async (action: string, args: Record<string, unknown>) => {
          options.questions!.push(action);
          if (action === "ask") {
            kept = { id, state: "answered", delivery: "handed_over",
              content: args.question_content, answer: { option: null, comment: "ANSWER-2053" } };
            linkOptions.onOperatorQuestionWaiting?.();
            return { ok: true, value: { question_id: id, revision: 1 } };
          }
          if (action === "accepted") {
            options.questions!.push(String(args.question_id));
            return { ok: true, value: {} };
          }
          const question = kept;
          kept = null;
          return { ok: true, value: { question } };
        },
        deliveryModes: () => undefined, send: (e: Envelope) => { if (e.type === "state_change") log.push({ src: "state", state: e.state }); },
        close: () => {}, currentSessionId: () => null, setSessionId: () => {}, reportSessionLifecycle: () => {},
        acknowledgeInterAgentDelivery: () => {}, flushInterAgentRetirements: async () => {}, reportDisconnectIntent: async () => {} } as never;
    },
    createHost: (cfg, hostOptions) => {
      host = new AgentHost(cfg, { ...hostOptions,
        queryOptions: { ...hostOptions.queryOptions, cwd: join(root, "project"), env, settingSources: [],
          ...(options.recordHooks ? { hooks: { UserPromptSubmit: [{ hooks: [async (input: { prompt_id?: string; prompt?: string }) => {
            log.push({ src: "hook", promptId: String(input.prompt_id), peer: String(input.prompt).includes("PEER-1564") }); return {}; }] }] } } : {}) },
        onTurnStart: info => { log.push({ src: "turn-start" }); hostOptions.onTurnStart?.(info); },
        queryFn: args => {
          const real = query(args);
          return new Proxy(real, { get(target, key) {
            if (key === Symbol.asyncIterator) return async function* () {
              for await (const m of target) {
                const frame = m as { type: string; subtype?: string; origin?: { kind?: string }; claude_code_version?: string; session_id?: string; result_index?: number };
                log.push({ src: "frame", type: frame.type, subtype: frame.subtype, origin: frame.origin?.kind,
                  version: frame.claude_code_version, session: frame.session_id, index: frame.result_index });
                yield m;
              }
            };
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          } });
        } });
      return host;
    },
  });
  let startupError: unknown;
  void running.catch(error => { startupError = error; });
  return {
    get host() { return host!; }, running, log,
    close: async () => {
      host?.close();
      try { await running; } catch { /* a run that failed to start is reported by its own wait */ }
      signals.forEach((name, i) => { for (const listener of process.listeners(name)) if (!listenersBefore[i]!.includes(listener)) process.off(name, listener); });
      if (startupError !== undefined) throw startupError;
    },
  };
}

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), "root-sending-native-"));
  mkdirSync(join(root, "project")); mkdirSync(join(root, "config"));
  writeFileSync(join(root, "config", ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));
  return root;
}
const states = (log: Entry[], from: number, to: number): string[] =>
  log.slice(from, to).flatMap(entry => entry.src === "state" ? [entry.state] : []);

it("N1: a root queued behind a running turn stays sending from its yield to its first model frame", async () => {
  const root = workspace(), log: Entry[] = [];
  const api = await provider(log, ["FIRST-1564", "SECOND-1564"]);
  const run = startRun({ root, port: api.port, log, prompt: "FIRST-1564 reply ok" });
  try {
    await until(() => log.some(e => e.src === "provider" && e.event === "held" && e.marker === "FIRST-1564"), 40_000, () => JSON.stringify(log));
    await run.host.send("SECOND-1564 reply ok");
    api.release("FIRST-1564");
    await until(() => log.some(e => e.src === "provider" && e.event === "held" && e.marker === "SECOND-1564"), 40_000, () => JSON.stringify(log));
    // Raw order for the second root, asserted before any state claim.
    const firstRest = log.findIndex(e => e.src === "state" && e.state === "waiting_input");
    const yield2 = log.findIndex((e, i) => i > firstRest && e.src === "turn-start");
    const init2 = log.findIndex((e, i) => i > yield2 && e.src === "frame" && e.subtype === "init");
    const held2 = log.findIndex(e => e.src === "provider" && e.event === "held" && e.marker === "SECOND-1564");
    expect([firstRest >= 0, yield2 > firstRest], `no second yield: ${JSON.stringify(log)}`).toEqual([true, true]);
    if (init2 < 0) throw new Error(`premise not met: no raw system/init for the second root: ${JSON.stringify(log)}`);
    const init = log[init2] as Extract<Entry, { src: "frame" }>;
    expect(init.version, "spawned CLI version").toBe(sdkVersion.claudeCodeVersion);
    expect(held2, "the held API request arrives after the second yield").toBeGreaterThan(yield2);
    // The state claim: no rest state between the first root's end and the release.
    const between = states(log, firstRest + 1, log.length);
    expect(between).not.toContain("idle");
    expect(between.at(-1)).toBe("sending");
    expect(states(log, yield2, log.length)).not.toContain("waiting_input");
    api.release("SECOND-1564");
    await until(() => log.some((e, i) => i > held2 && e.src === "state" && e.state === "waiting_input"), 40_000, () => JSON.stringify(log));
    expect(states(log, held2, log.length)).toContain("thinking");
  } finally {
    await run.close();
    await api.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

it("N2: after a resume, a hookless notification result under a held root leaves the state sending", async () => {
  const root = workspace(), log: Entry[] = [];
  const api = await provider(log, ["PEER-1564"], [{ when: "START-1564", name: "Bash",
    input: { command: "sleep 20", description: "fixture task", run_in_background: true } }]);
  try {
    // Run 1 starts a background task and ends with it still running.
    const first = startRun({ root, port: api.port, log, prompt: "START-1564 run the task", allowedTools: ["Bash"] });
    try {
      await until(() => log.some(e => e.src === "state" && e.state === "waiting_input"), 40_000, () => JSON.stringify(log));
    } finally { await first.close(); }
    const session = (log.find(e => e.src === "frame" && e.subtype === "init") as Extract<Entry, { src: "frame" }> | undefined)?.session;
    expect(session, "run 1 reported its session").toBeTypeOf("string");
    const mark = log.length;
    // Run 2 resumes that session with a peer input queued at start; its API call is held.
    const second = startRun({ root, port: api.port, log, prompt: "PEER-1564 reply ok", resume: session!, recordHooks: true });
    try {
      await until(() => log.some((e, i) => i >= mark && e.src === "provider" && e.event === "held"), 40_000, () => JSON.stringify(log.slice(mark)));
      await delay(500);
      const run2 = log.slice(mark);
      const detail = () => JSON.stringify(run2);
      const yielded = run2.findIndex(e => e.src === "turn-start");
      const late = run2.findIndex((e, i) => i > yielded && e.src === "frame" && e.type === "result" && e.origin === "task-notification");
      const frames = (from: number, to: number) => run2.slice(from, to).flatMap(e => e.src === "frame" ? [e.type] : []);
      // Preconditions, asserted first: they decide whether the state claim is about this race.
      expect(yielded, `the root was yielded: ${detail()}`).toBeGreaterThanOrEqual(0);
      expect(late, `a task-notification result arrived after the yield: ${detail()}`).toBeGreaterThan(yielded);
      const lateFrame = run2[late] as Extract<Entry, { src: "frame" }>;
      expect(lateFrame.session, "the result belongs to the resumed session").toBe(session);
      expect(lateFrame.index, "the result index advances").toBeTypeOf("number");
      expect(lateFrame.subtype, "the result is a success").toBe("success");
      expect(frames(yielded, late).filter(type => type === "assistant" || type === "stream_event" || type === "user"),
        `no model or tool frame between the yield and the result: ${detail()}`).toEqual([]);
      expect(run2.slice(0, late).filter(e => e.src === "hook"), `the result is hookless: ${detail()}`).toEqual([]);
      const hook = run2.findIndex((e, i) => i > late && e.src === "hook");
      expect(hook, `the root's own hook follows the result: ${detail()}`).toBeGreaterThan(late);
      expect((run2[hook] as Extract<Entry, { src: "hook" }>).peer, "that hook carries this fixture's peer input").toBe(true);
      const initAfter = run2.findIndex((e, i) => i > late && e.src === "frame" && e.subtype === "init");
      expect(initAfter, `an init follows the result, so the unfixed host would derive idle: ${detail()}`).toBeGreaterThan(late);
      const initFirst = run2.findIndex(e => e.src === "frame" && e.subtype === "init");
      const order = initFirst < late ? "an init before the result, another after it" : "the result before any init";
      // The state claim, with the order that actually ran in the message.
      const after = states(run2, late + 1, run2.length);
      expect(after, `${order}: ${detail()}`).not.toContain("idle");
      expect(after.at(-1), order).toBe("sending");
      api.release("PEER-1564");
      await until(() => log.some((e, i) => i > mark + late && e.src === "state" && e.state === "thinking"), 40_000, () => JSON.stringify(log.slice(mark)));
    } finally { await second.close(); }
  } finally {
    await api.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 150_000);

it("asks through the CLI and starts one input for the operator answer", async () => {
  const root = workspace(), log: Entry[] = [], questions: string[] = [];
  const api = await provider(log, ["ANSWER-2053"], [{
    when: "ASK-2053", name: "mcp__kaoiro__leave_question",
    input: { decision: "Which?", background: "Needed", recommendation: "None",
      waiting: true, meanwhile: "Selection" },
  }]);
  const run = startRun({ root, port: api.port, log, prompt: "ASK-2053", questions });
  try {
    api.release("ANSWER-2053");
    await until(() => questions.length >= 5, 45_000,
      () => JSON.stringify({ questions, log }));
    expect(log).toContainEqual(expect.objectContaining({
      src: "frame", subtype: "init", version: sdkVersion.claudeCodeVersion,
    }));
    expect(log.filter(e => e.src === "provider" && e.event === "request")).toHaveLength(1);
    expect(log.filter(e => e.src === "turn-start")).toHaveLength(2);
    expect(questions).toEqual(["ask", "claim", "accepted",
      "ed9db22f-1413-43ad-b11d-fb9ed8c5a116", "claim"]);
  } finally {
    await run.close();
    await api.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 90_000);
