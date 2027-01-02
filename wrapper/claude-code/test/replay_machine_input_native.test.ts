import "../../../scripts/test/fixtures/test-isolation.mjs";
// Issue #2281: every input below goes through the real CLI composition and the
// pinned Claude CLI. A restore must show the instructions a running session
// shows, and nothing that the CLI, the wrapper or a peer wrote.
import { createServer, type ServerResponse } from "node:http";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runClaudeCli } from "../src/cli.js";
import { reconstructHistory } from "../src/history.js";
import { AgentHost } from "../src/host.js";
import { hasMachineInputMark } from "../src/machine_input.js";
import { phoenixLoopback } from "./fixtures/phoenix_loopback.js";
import { readRequestBody } from "./fixtures/read_request_body.js";

it("replays only the instructions of the operator", async () => {
  const root = await mkdtemp(join(tmpdir(), "kaoiro-replay-native-"));
  const waitFor = (file: string) => `while [ ! -f ${join(root, file)} ]; do sleep 0.05; done`;
  const go = (file: string) => writeFile(join(root, file), "");
  let held: (() => void) | undefined, calls = 0, searched = false, reserved = false;
  const pushes: string[] = [], receipts: string[] = [];
  const provider = createServer(async (req, res: ServerResponse) => {
    const raw = await readRequestBody(req); if (raw === undefined) return;
    if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(req.url?.includes("count_tokens") ? '{"input_tokens":10}' : "{}"); return;
    }
    const body = JSON.parse(raw), last = JSON.stringify(body.messages.at(-1));
    const offered = (name: string) => body.tools?.some((tool: any) => tool.name === name);
    const compact = "mcp__kaoiro__request_compact";
    const summary = JSON.stringify(body.messages).includes("detailed summary of the conversation");
    const fresh = !summary && !last.includes("tool_result");
    const bash = (command: string, extra = {}) => ({ name: "Bash", input: { command, description: "fixture", ...extra } });
    const use = fresh && last.includes("OP-NOTIFY") ? bash(waitFor("task"), { run_in_background: true })
      : fresh && last.includes("OP-MIDDLE") ? bash(waitFor("middle"))
      : fresh && last.includes("OP-TOOL") ? bash(waitFor("tool"))
      : summary || reserved || !JSON.stringify(body.messages).includes("OP-COMPACT") ? undefined
      : searched || offered(compact) ? { name: compact, input: { reason: "probe", resume_prompt: "NOTE-2281" } }
      : { name: "ToolSearch", input: { query: `select:${compact}` } };
    if (use?.name === "ToolSearch") searched = true;
    if (use?.name === compact) reserved = true;
    const emit = (type: string, data = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    res.writeHead(200, { "content-type": "text/event-stream" });
    emit("message_start", { message: { id: `msg_${++calls}`, type: "message", role: "assistant", model: body.model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
    emit("content_block_start", { index: 0, content_block: use
      ? { type: "tool_use", id: `toolu_${calls}`, name: use.name, input: {} } : { type: "text", text: "" } });
    emit("content_block_delta", { index: 0, delta: use
      ? { type: "input_json_delta", partial_json: JSON.stringify(use.input) } : { type: "text_delta", text: "ANSWER" } });
    const finish = () => {
      emit("content_block_stop", { index: 0 });
      emit("message_delta", { delta: { stop_reason: use ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } });
      emit("message_stop"); res.end();
    };
    if (fresh && last.includes("OP-SLOW")) held = finish; else finish();
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const port = (provider.address() as { port: number }).port;
  const wire = await phoenixLoopback(() => ({ inter_agent_delivery_modes: "v1", inter_agent_reply_basis: "v1",
    work_control: "v1", delivery_policy: "v1", inter_agent_delivery_incarnation: "i" }), (event, payload) => {
    if (event === "yield_claim") return { granted: true };
    if (event === "envelope" && payload.type === "permission_request")
      wire.push("permission_decision", { request_id: (payload.payload as any).request_id, allow: true });
    return {};
  });
  const config = { agent_id: "self", display_name: "Self", persona: { id: "p", name: "P", sprite_set: "p" },
    server_url: wire.url, cwd: root, model: "claude-haiku-4-5-20251001", allowed_tools: ["Bash"], in_flight_delivery_enabled: true,
    initial_prompt: "OP-INITIAL" };
  let host!: AgentHost;
  const running = runClaudeCli({
    parseCliArgs: () => ({ configPath: "native" }),
    loadConfig: () => config,
    createHost: (cfg, options) => {
      host = new AgentHost(cfg, { ...options,
        onPushedInputDecision: decision => { receipts.push(decision.kind); options.onPushedInputDecision?.(decision); },
        queryOptions: { ...options.queryOptions, cwd: root, settingSources: [], env: { PATH: process.env.PATH, HOME: root,
          TMPDIR: root, CLAUDE_CONFIG_DIR: join(root, "config"), ANTHROPIC_API_KEY: "placeholder",
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } } });
      const push = host.pushLiveInput.bind(host);
      host.pushLiveInput = args => { const out = push(args); if (out.kind === "pushed") pushes.push(args.kind); return out; };
      return host;
    },
  });
  const sent = (type: string) => wire.received.filter(x => x.event === "envelope" && x.payload.type === type);
  const check = (fn: () => void) => vi.waitFor(fn, { timeout: 15_000, interval: 20 });
  let turns = 0;
  const ended = async (count: number) => { turns += count; await check(() => expect(sent("result").length).toBe(turns)); };
  const instruct = (text: string) => wire.push("instruction", { version: "0", text });
  const peer = (seq: number, body: string, grant: string) => wire.push("envelope", { version: "0", agent_id: "director",
    persona: { id: "p", name: "P", sprite_set: "p" }, ts: "T", type: "inter_agent_message", state: "thinking", delivery_seq: seq,
    payload: { to: "self", conversation_id: `cid${seq}`, turn_number: 1, kind: "request", body, work: { work_id: "W" },
      delivery_authority: { requested: grant, granted: grant,
        ...(grant === "yield" ? { yield_token: "y", work_id: "W", authority_epoch: 1 } : {}) } } });
  try {
    await check(() => expect(wire.joins).toBe(1));
    wire.push("delivery_policy", { version: "0", revision: 1, policy: "on" });
    wire.push("persona_prompt", { version: "0", prompt: "Native fixture." });
    await ended(1);
    instruct("OP-NOTIFY"); await ended(1); await go("task"); await ended(1);
    wire.push("work_notice", { version: "0", work: { work_id: "W" }, op: "cancel", reason: "probe" }); await ended(1);
    instruct("OP-SLOW"); await check(() => expect(held).toBeDefined());
    peer(1, "PEER-FOLD", "early"); await check(() => expect(pushes).toEqual(["fold"])); held!(); await ended(2);
    // The control: an operator instruction pushed the same way has no mark.
    held = undefined; instruct("OP-SLOW again"); await check(() => expect(held).toBeDefined());
    wire.push("instruction", { version: "0", text: "OP-FOLD", delivery_intent: "early" });
    await check(() => expect(pushes).toEqual(["fold", "fold"])); held!(); await ended(2);
    peer(2, "PEER-WORK OP-TOOL", "normal");
    await check(() => expect(sent("log").filter(x => (x.payload.payload as any).kind === "tool_use")).toHaveLength(2));
    peer(3, "PEER-YIELD", "yield");
    await check(() => expect(wire.received.some(x => x.event === "yield_claim")).toBe(true));
    await go("tool"); await ended(2);
    instruct("OP-MIDDLE");
    await check(() => expect(sent("log").filter(x => (x.payload.payload as any).kind === "tool_use")).toHaveLength(3));
    wire.push("instruction", { version: "0", text: "OP-MIDTOOL", delivery_intent: "early" });
    await check(() => expect(pushes).toHaveLength(4)); await go("middle"); await ended(1);
    instruct("OP-COMPACT"); await ended(3);
    instruct("OP-LAST"); await ended(1);
    // Each pushed input became a turn of its own, by its receipt.
    expect({ pushes, receipts }).toEqual({ pushes: ["fold", "fold", "cut", "fold"], receipts: ["root", "root", "root", "fold"] });

    const projects = join(root, "config", "projects");
    const files = (await readdir(projects, { recursive: true })).filter(f => /\/[0-9a-f-]{36}\.jsonl$/.test(f));
    expect(files).toHaveLength(1);
    const transcript = await readFile(join(projects, files[0]!), "utf8");
    const rows = transcript.split("\n").filter(Boolean).map(l => JSON.parse(l)).filter(r => r.type === "user" && !r.isMeta);
    const text = (row: any) => typeof row.message.content === "string" ? row.message.content
      : row.message.content.map((b: any) => b.text ?? "").join("");
    // Every kind of machine input did reach the transcript, with its mark.
    for (const [start, marked, source] of [["<task-notification>", false, "system"], ["Work notice:", true, "sdk"],
      ["[Mid-turn peer delivery", true, "sdk"], ["[Director yield", true, "sdk"], ["This session is being continued", false, undefined],
      ["<command-name>/compact", true, undefined], ["<local-command-stdout>", false, undefined],
      ["[kaoiro] Compaction has finished.", true, "sdk"]] as const) {
      const found = rows.filter(row => text(row).startsWith(start));
      expect(found.map(row => [hasMachineInputMark(row.uuid), row.promptSource]), start).toEqual([[marked, source]]);
    }
    const shown = (logs: any[]) => logs.filter(log => log.payload.kind === "user").map(log => log.payload.text);
    const live = shown(sent("log").map(x => x.payload));
    expect(live).toEqual(["OP-NOTIFY", "OP-SLOW", "OP-SLOW again", "OP-FOLD", "OP-MIDDLE", "OP-MIDTOOL", "OP-COMPACT", "OP-LAST"]);
    // A running session never echoes the launch prompt, but the operator wrote it.
    const replay = reconstructHistory(transcript, config, "s", () => "T") as any[];
    expect(shown(replay)).toEqual(["OP-INITIAL", ...live]);
    // The row follows the tool result; its time is that of the arrival.
    const at = (test: (payload: any) => boolean) => Date.parse(replay.find(log => test(log.payload)).ts);
    const folded = at(x => x.text === "OP-MIDTOOL");
    const id = replay.find(log => log.payload.kind === "tool_use" && log.payload.input.command?.includes("middle")).payload.tool_use_id;
    expect(folded).toBeGreaterThan(at(x => x.kind === "tool_use" && x.tool_use_id === id));
    expect(folded).toBeLessThan(at(x => x.kind === "tool_result" && x.tool_use_id === id));
  } finally {
    await go("task"); await go("tool"); await go("middle"); held?.();
    host?.close(); await running; await wire.close(); provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
