#!/usr/bin/env node
// A fake `muse acp` agent for the muse adapter tests: plain ACP over stdio,
// no vendor extensions. It answers initialize / session/new / session/resume,
// echoes prompts, can ask for permission, can sleep until cancelled, and
// connects to the kaoiro MCP server it is handed (listing its tools into
// KAOIRO_TEST_MUSE_TOOLS_FILE when that is set).
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

if (process.argv[2] === "usage") {
  if (process.argv.length !== 4 || process.argv[3] !== "--json") process.exit(2);
  const hanging = process.env.KAOIRO_TEST_USAGE_HANG_FILE;
  if (hanging) {
    const { spawn } = await import("node:child_process");
    // A group signal must reach a descendant while the leader resists TERM.
    const member = spawn(process.execPath, ["-e", "setTimeout(() => {}, 6000)"],
      { stdio: "ignore" });
    process.on("SIGTERM", () => writeFileSync(hanging + ".term", "yes"));
    member.once("exit", (_code, signal) => writeFileSync(hanging + ".member",
      String(signal)));
    writeFileSync(hanging, String(process.pid));
    await new Promise(resolve => setTimeout(resolve, 6000));
    process.exit(1);
  }
  const allowance = process.env.KAOIRO_TEST_ALLOWANCE_FILE
    ? readFileSync(process.env.KAOIRO_TEST_ALLOWANCE_FILE, "utf8")
    : process.env.KAOIRO_TEST_ALLOWANCE;
  if (!allowance) process.exit(1);
  if (process.env.KAOIRO_TEST_MUSE_PROMPTS_FILE &&
      !existsSync(process.env.KAOIRO_TEST_MUSE_PROMPTS_FILE)) process.exit(2);
  await new Promise(resolve =>
    process.stdout.write(allowance, resolve));
  process.exit(0);
} else if (process.env.KAOIRO_TEST_LAUNCH_FILE) {
  writeFileSync(process.env.KAOIRO_TEST_LAUNCH_FILE, JSON.stringify({
    args: process.argv.slice(2), env: process.env,
  }));
}

const sid = "fixture-session";
let model = "muse-spark-1.3";
let effort = process.env.KAOIRO_TEST_MUSE_EFFORT ?? "high";
let mode = process.env.KAOIRO_TEST_MODE_CURRENT_UNADVERTISED
  ? "promptUnmatched" : "allow-all";
const MODES = [
  { id: "allow-all", name: "Allow all" },
  { id: "promptUnmatched", name: "Ask before unmatched actions" },
  { id: "deny-unmatched", name: "Deny unmatched actions" },
];
const modes = () => ({ currentModeId: mode, availableModes:
  (process.env.KAOIRO_TEST_MODE_MISSING || process.env.KAOIRO_TEST_MODE_CURRENT_UNADVERTISED)
    ? MODES.filter(m => m.id !== "promptUnmatched") : MODES });
let promptCount = 0;
const MODELS = [
  { value: "muse-spark-1.3", name: "Muse Spark 1.3" },
  { value: "muse-wonder", name: "Muse Wonder" },
];
const EFFORTS = [
  { value: "low", name: "low" },
  { value: "high", name: "high" },
];
const configOptions = () => [
  ...(process.env.KAOIRO_TEST_MODE_CONFIG_CONFLICT ? [{ id: "mode", name: "Mode",
    category: "mode", type: "select", currentValue: "allow-all", options: MODES.map(m => ({ value: m.id, name: m.name })) }] : []),
  { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: MODELS },
  { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: effort, options: EFFORTS },
].filter(option => !(process.env.KAOIRO_TEST_START_MISSING_AXIS === option.category));
const reply = (id, result) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
const fail = (id, message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message } }) + "\n");
const notification = (method, params) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
const update = (data) => notification("session/update", { sessionId: sid, update: data });
const textChunk = (text) =>
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

const waiters = new Map();
const awaitResponse = (id) => new Promise((resolve) => waiters.set(id, resolve));
let sleepingPrompt;
let frameSeq = 0;
const framesOutcomes = {};
let mcpClient;
let connecting = Promise.resolve();
let deferredServers;

async function connectMcp(servers) {
  if (process.env.KAOIRO_TEST_MUSE_NO_MCP) return;
  const mcp = servers?.[0];
  if (!mcp || mcp.type !== "http") return;
  const headers = Object.fromEntries((mcp.headers ?? []).map((h) => [h.name, h.value]));
  if (process.env.KAOIRO_TEST_MUSE_BAD_AUTH) headers.Authorization = "Bearer invalid";
  const transport = new StreamableHTTPClientTransport(new URL(mcp.url), {
    requestInit: { headers },
  });
  mcpClient = new Client({ name: "muse-fixture", version: "0" });
  connecting = (async () => {
    await mcpClient.connect(transport);
    const tools = await mcpClient.listTools();
    if (process.env.KAOIRO_TEST_MUSE_TOOLS_FILE) {
      writeFileSync(
        process.env.KAOIRO_TEST_MUSE_TOOLS_FILE,
        JSON.stringify(tools.tools.map((t) => t.name)),
      );
    }
  })().catch(() => {});
  // Not awaited by the caller: like the real agent, the fixture connects
  // its MCP servers asynchronously and the session opens first; a prompt
  // that needs a tool awaits `connecting` itself.
}

function finish(id, text, stopReason = "end_turn") {
  if (text) textChunk(text);
  reply(id, { stopReason });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  void (async () => {
    const msg = JSON.parse(line);
    if (msg.method && process.env.KAOIRO_TEST_ACP_METHODS_FILE) {
      appendFileSync(process.env.KAOIRO_TEST_ACP_METHODS_FILE, `${msg.method}\n`);
    }
    if (msg.method === undefined && waiters.has(msg.id)) {
      const resolve = waiters.get(msg.id);
      waiters.delete(msg.id);
      resolve(msg);
      return;
    }
    switch (msg.method) {
      case "initialize":
        if (process.env.KAOIRO_TEST_MUSE_HANG_INIT) break;
        reply(msg.id, {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            ...(process.env.KAOIRO_TEST_MUSE_PROMPT_CAPS ? {
              promptCapabilities: JSON.parse(process.env.KAOIRO_TEST_MUSE_PROMPT_CAPS),
            } : {}),
            mcpCapabilities: { http: true, sse: false },
            sessionCapabilities: { list: {}, resume: {}, close: {} },
          },
          authMethods: [],
        });
        break;
      case "session/new":
        if (process.env.KAOIRO_TEST_MUSE_HANG_NEW) break;
        if (process.env.KAOIRO_TEST_MCP_ON_PROMPT) deferredServers = msg.params.mcpServers;
        else void connectMcp(msg.params.mcpServers);
        reply(msg.id, { sessionId: sid, configOptions: configOptions(), modes: modes() });
        break;
      case "session/list":
        reply(msg.id, { sessions: [{ sessionId: sid, cwd: msg.params.cwd }] });
        break;
      case "session/resume":
        if (msg.params.sessionId !== sid) return fail(msg.id, "unknown session");
        void connectMcp(msg.params.mcpServers);
        reply(msg.id, { configOptions: configOptions(), modes: modes() });
        break;
      case "session/set_mode":
        if (process.env.KAOIRO_TEST_MUSE_HANG_MODE) break;
        if (process.env.KAOIRO_TEST_MODE_REJECT) return fail(msg.id, "rejected");
        if (process.env.KAOIRO_TEST_MODE_NO_UPDATE) return reply(msg.id, {});
        if (process.env.KAOIRO_TEST_MODE_CONFLICT) {
          update({ sessionUpdate: "current_mode_update", currentModeId: "promptUnmatched" });
          update({ sessionUpdate: "current_mode_update", currentModeId: "allow-all" });
          return reply(msg.id, {});
        }
        if (!MODES.some((m) => m.id === msg.params.modeId)) {
          return fail(msg.id, "unknown mode");
        }
        mode = msg.params.modeId;
        update({ sessionUpdate: "current_mode_update", currentModeId: mode });
        reply(msg.id, {});
        break;
      case "session/load": {
        if (process.env.KAOIRO_TEST_HISTORY) {
          if (!msg.params.mcpServers?.length) return fail(msg.id, "missing MCP");
          update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello " } });
          update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "world" } });
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } });
          update({ sessionUpdate: "tool_call", toolCallId: "past", title: "past call", kind: "other", status: "completed" });
          if (process.env.KAOIRO_TEST_HISTORY === "permission") {
            const id = 737;
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id,
              method: "session/request_permission", params: { sessionId: sid,
                toolCall: { toolCallId: "past", title: "past call" },
                options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }] } }) + "\n");
            await awaitResponse(id);
          }
          if (process.env.KAOIRO_TEST_HISTORY === "error") return fail(msg.id, "load failed");
          if (process.env.KAOIRO_TEST_HISTORY === "hang") break;
          if (process.env.KAOIRO_TEST_HISTORY === "delay") {
            setTimeout(() => reply(msg.id, { configOptions: configOptions(), modes: modes() }), 300);
            break;
          }
        }
        reply(msg.id, { configOptions: configOptions(), modes: modes() });
        break;
      }
      case "session/prompt": {
        const capture = process.env.KAOIRO_TEST_MUSE_BLOCKS_FILE;
        if (capture) {
          const prompt = msg.params.prompt;
          const blocks = prompt.map(block => {
            if (block.type === "image") {
              const { data, ...fields } = block;
              return { ...fields,
                checksum: createHash("sha256").update(data).digest("hex") };
            }
            if (block.type === "text") {
              return { type: "text", bytes: Buffer.byteLength(block.text) };
            }
            return block;
          });
          appendFileSync(capture, JSON.stringify({
            blocks, bytes: Buffer.byteLength(JSON.stringify(prompt)),
          }) + "\n");
        }
        if (process.env.KAOIRO_TEST_MUSE_PROMPT_ERROR) {
          const error = JSON.parse(process.env.KAOIRO_TEST_MUSE_PROMPT_ERROR);
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error }) + "\n");
          return;
        }
        if (deferredServers) {
          await connectMcp(deferredServers);
          await connecting;
          deferredServers = undefined;
        }
        const text = msg.params.prompt[0].text;
        promptCount += 1;
        if (process.env.KAOIRO_TEST_MUSE_PROMPTS_FILE) {
          const { appendFileSync } = await import("node:fs");
          appendFileSync(
            process.env.KAOIRO_TEST_MUSE_PROMPTS_FILE,
            JSON.stringify(text) + "\n",
          );
        }
        if (process.env.MUSE_PROMPT_CRASH_MARKER) {
          const { existsSync, writeFileSync } = await import("node:fs");
          if (!existsSync(process.env.MUSE_PROMPT_CRASH_MARKER)) {
            writeFileSync(process.env.MUSE_PROMPT_CRASH_MARKER, "received");
            process.exit(1);
          }
        }
        if (process.env.KAOIRO_TEST_MUSE_FAIL_FIRST_PROMPT && promptCount === 1) {
          return fail(msg.id, "fixture first prompt failure");
        }
        const lastLine = text.split("\n").pop();
        if (lastLine === "partial-update") {
          effort = "low";
          update({ sessionUpdate: "config_option_update",
            configOptions: configOptions().filter(option => option.category !== "model") });
          return finish(msg.id, "updated");
        }
        if (lastLine === "unsafe-config-mode") {
          update({ sessionUpdate: "config_option_update", configOptions: [
            ...configOptions(), { id: "mode", name: "Mode", category: "mode",
              type: "select", currentValue: "allow-all", options: MODES.map(m => ({
                value: m.id, name: m.name,
              })) },
          ] });
          return finish(msg.id, "unsafe mode accepted");
        }
        if (lastLine === "unsafe-mode") {
          update({ sessionUpdate: "current_mode_update", currentModeId: "allow-all" });
          return;
        }
        if (lastLine === "sleep") {
          sleepingPrompt = msg.id;
          update({ sessionUpdate: "tool_call", toolCallId: "long", title: "sleep",
            status: "in_progress", kind: "execute" });
          break;
        }
        if (lastLine === "fail") return fail(msg.id, "fixture turn failure");
        if (lastLine === "refuse") return finish(msg.id, "refused", "refusal");
        // "frames:<name>" replays a scripted list of raw ACP frames from
        // KAOIRO_TEST_MUSE_FRAMES_FILE ({ <name>: { batch?, frames } }). Only
        // the session id and the ids of permission requests are rewritten, to
        // this fixture's own; every other byte of a frame is sent as given.
        // Unless `batch`, a request is answered before the next frame goes
        // out. The outcome of each request is recorded in order.
        if (lastLine.startsWith("frames:")) {
          const name = lastLine.slice("frames:".length);
          const script = JSON.parse(
            readFileSync(process.env.KAOIRO_TEST_MUSE_FRAMES_FILE, "utf8"))[name];
          const outcomes = [];
          const pending = [];
          const send = (frame) => {
            const out = structuredClone(frame);
            if (out.params?.sessionId !== undefined) out.params.sessionId = sid;
            if (out.method === "session/request_permission") {
              out.id = `frame-${++frameSeq}`;
              const slot = outcomes.length;
              outcomes.push(undefined);
              pending.push(awaitResponse(out.id)
                .then((answer) => { outcomes[slot] = answer.result?.outcome; }));
            }
            return JSON.stringify(out) + "\n";
          };
          if (script.batch) {
            process.stdout.write(script.frames.map(send).join(""));
          } else {
            for (const frame of script.frames) {
              process.stdout.write(send(frame));
              await Promise.all(pending);
            }
          }
          await Promise.all(pending);
          framesOutcomes[name] = outcomes;
          writeFileSync(process.env.KAOIRO_TEST_MUSE_FRAMES_OUTCOMES_FILE,
            JSON.stringify(framesOutcomes));
          return finish(msg.id, "frames done");
        }
        if (lastLine === "permission") {
          update({ sessionUpdate: "tool_call", toolCallId: "perm-tool", title: "write fixture",
            status: "in_progress", kind: "edit" });
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: "perm-1",
            method: "session/request_permission", params: { sessionId: sid,
              toolCall: { toolCallId: "perm-tool", title: "write fixture", rawInput: { path: "x" } },
              options: [
                { optionId: "yes", name: "Allow", kind: "allow_once" },
                { optionId: "always", name: "Allow always", kind: "allow_always" },
                { optionId: "no", name: "Reject", kind: "reject_once" },
              ] } }) + "\n");
          if (process.env.KAOIRO_TEST_PERMISSION_FLIP) {
            setTimeout(() => update({ sessionUpdate: "current_mode_update",
              currentModeId: "allow-all" }), 20);
          }
          const answer = await awaitResponse("perm-1");
          if (process.env.KAOIRO_TEST_PERMISSION_RESULT) {
            writeFileSync(process.env.KAOIRO_TEST_PERMISSION_RESULT, JSON.stringify(answer));
          }
          const outcome = answer.result?.outcome;
          finish(msg.id, outcome?.outcome === "selected" && outcome.optionId !== "no"
            ? "allowed" : "denied");
          break;
        }
        if (lastLine === "whoami-tool") {
          await connecting;
          const result = await mcpClient.callTool({ name: "whoami", arguments: {} });
          finish(msg.id, JSON.stringify(result));
          break;
        }
        // Reply-wait scenarios (issue 1835): the model calls send_to_agent. The
        // command is the whole prompt, or the body of a peer message.
        const command = text.split("\n").map((l) => l.replace(/^.*query: /, ""))
          .find((l) => l.startsWith("send-wait:") || l.startsWith("two-sends:"));
        if (command?.startsWith("send-wait:")) {
          // send-wait:<wait 0|1>:<timeout_ms>:<mcp budget ms>:<hold ms>:<conversation id>
          await connecting;
          const [, wait, timeoutMs, mcpMs, holdMs, cid] = command.split(":");
          const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
          const log = (entry) => appendFileSync(process.env.KAOIRO_TEST_SEND_LOG,
            JSON.stringify({ ...entry, abs: Date.now() }) + "\n");
          let out;
          try {
            const result = await mcpClient.callTool({ name: "send_to_agent",
              arguments: { to: "peer.agent", kind: "query", body: "ask",
                ...(cid ? { conversation_id: cid } : {}),
                ...(wait === "1" ? { wait_for_response: true, timeout_ms: Number(timeoutMs) } : {}) } },
            undefined, { timeout: Number(mcpMs) });
            out = result.content?.[0]?.text ?? JSON.stringify(result);
          } catch (error) { out = "MCP-ERROR " + String(error?.message ?? error); }
          log({ at: "tool-returned", text: out });
          if (Number(holdMs) > 0) await sleep(Number(holdMs));
          log({ at: "turn-end" });
          return finish(msg.id, "done");
        }
        if (command?.startsWith("two-sends:")) {
          // A closing send and a waiting send on another conversation, together.
          await connecting;
          const call = (label, args) => mcpClient.callTool({ name: "send_to_agent",
            arguments: { to: "peer.agent", body: "x", ...args } }, undefined, { timeout: 20000 })
            .then((r) => r.content?.[0]?.text ?? "", (e) => "MCP-ERROR " + String(e?.message ?? e))
            .then((out) => appendFileSync(process.env.KAOIRO_TEST_SEND_LOG,
              JSON.stringify({ at: "tool-returned", label, text: out, abs: Date.now() }) + "\n"));
          await Promise.all([
            call("a", { kind: "done", conversation_id: "cid-a" }),
            call("b", { kind: "query", conversation_id: "cid-b", wait_for_response: true, timeout_ms: 15000 }),
          ]);
          appendFileSync(process.env.KAOIRO_TEST_SEND_LOG,
            JSON.stringify({ at: "turn-end", abs: Date.now() }) + "\n");
          return finish(msg.id, "done");
        }
        // question:<own|late>[:<ms>]: as in the Grok fixture.
        if (lastLine.startsWith("question:")) {
          const [, when, ms] = lastLine.split(":");
          await connecting;
          if (when === "late") finish(msg.id, "");
          else sleepingPrompt = msg.id;
          if (when === "late") setTimeout(() => void mcpClient.callTool({
            name: "request_session_reset", arguments: { mode: "new" } }).catch(() => {}), 100);
          setTimeout(() => void mcpClient.callTool({ name: "ask_user_question", arguments: { questions: [{
            question: "Go?", header: "Go", multiSelect: false, options: [
              { label: "Yes", description: "y" }, { label: "No", description: "n" }] }] } }, undefined, ms ? { timeout: Number(ms) } : {}).catch(() => {}), when === "late" ? 100 : 0);
          break;
        }
        if (lastLine === "hold-permission") {
          sleepingPrompt = msg.id;
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: "held",
            method: "session/request_permission", params: { sessionId: sid,
              toolCall: { toolCallId: "held", title: "held" },
              options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }] } }) + "\n");
          return void awaitResponse("held");
        }
        if (lastLine.startsWith("reset:")) {
          await connecting;
          const [, mode, ending] = lastLine.split(":");
          const result = await mcpClient.callTool({
            name: "request_session_reset",
            arguments: { mode, reason: "fixture reset" } });
          if (ending === "fail") return fail(msg.id, "fixture turn failure");
          finish(msg.id, JSON.stringify(result),
            ending === "cancel" ? "cancelled" : "end_turn");
          break;
        }
        if (lastLine === "plan-update") {
          update({ sessionUpdate: "plan", entries: [
            { content: "Read the prompt", status: "completed", priority: "high" },
            { content: "Write the reply", status: "in_progress", priority: "high" },
            { content: "Review", status: "pending", priority: "medium" },
          ] });
        }
        update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
        update({ sessionUpdate: "tool_call", toolCallId: "echo-tool", title: "echo",
          status: "in_progress", kind: "other" });
        update({ sessionUpdate: "tool_call_update", toolCallId: "echo-tool", status: "completed" });
        update({ sessionUpdate: "usage_update", used: 100, size: 1000 });
        finish(msg.id, `echo:${lastLine}`);
        break;
      }
      case "session/cancel":
        if (process.env.KAOIRO_TEST_CANCEL_FILE) {
          const { appendFileSync } = await import("node:fs");
          appendFileSync(process.env.KAOIRO_TEST_CANCEL_FILE, "cancel\n");
        }
        if (process.env.KAOIRO_TEST_PROGRESS_ON_CANCEL) {
          update({ sessionUpdate: "tool_call_update", toolCallId: "long",
            status: "in_progress" });
        }
        if (process.env.KAOIRO_TEST_IGNORE_CANCEL) break;
        const hold = process.env.KAOIRO_TEST_HOLD_CANCEL_FILE;
        while (hold && !existsSync(hold)) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        if (sleepingPrompt !== undefined) {
          const id = sleepingPrompt;
          sleepingPrompt = undefined;
          finish(id, "", "cancelled");
        }
        break;
      default:
        if (msg.id !== undefined) fail(msg.id, "method not found");
    }
  })().catch(() => process.exit(10));
});
