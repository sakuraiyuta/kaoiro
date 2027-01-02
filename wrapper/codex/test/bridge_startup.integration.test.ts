import "../../../scripts/test/fixtures/test-isolation.mjs";
import { requireBuiltRunner } from "../../../scripts/test/fixtures/built-runner.mjs";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDescriptor } from "@kaoiro/agent-common";
import { expect, it, vi } from "vitest";
import { AppServerSession } from "../src/app_server_session.js";
import { AppServerTransport, type AppServerThreadOptions } from "../src/app_server_transport.js";
import { CodexHost } from "../src/host.js";

// The child, bridge, socket, and handler are real. Only the bridge's entry
// point is delayed; required/startup policy comes from production composition.
// Analytics/plugins are disabled in the isolated home (plugin clones can race
// cleanup); CLI update traffic remains possible on offline runners.
it.each([
  ["app-server", false], ["app-server", true],
] as const)("%s waits for the bridge and fails closed on startup timeout=%s", async (engine, timeout) => {
  requireBuiltRunner();
  const home = await mkdtemp(join(tmpdir(), "fuji-348-bridge-startup-"));
  const requests: Array<{ input: Array<Record<string, unknown>> }> = [];
  let toolCalls = 0;
  const provider = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    const n = requests.length;
    const output = n % 2 === 1 ? [{
      type: "custom_tool_call", id: `fc_${n}`, call_id: `call_${n}`, name: "exec", status: "completed",
      input: 'text("OFFERS " + ALL_TOOLS.map(t => t.name).filter(n => n.startsWith("mcp__")) + ";"); const result = await tools.mcp__kaoiro__probe({}); text(result);',
    }] : [{
      type: "message", id: `msg_${n}`, role: "assistant", status: "completed", phase: "final_answer",
      content: [{ type: "output_text", text: "DONE", annotations: [] }],
    }];
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { id: `r${n}`, object: "response", status: "in_progress", output: [] } },
      ...output.flatMap((item, output_index) => [
        { type: "response.output_item.added", output_index, item: { ...item, status: "in_progress" } },
        { type: "response.output_item.done", output_index, item },
      ]),
      { type: "response.completed", response: { id: `r${n}`, object: "response", status: "completed", output,
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    response.end();
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const address = provider.address();
  if (!address || typeof address === "string") throw new Error("No local provider port");
  let session: AppServerSession | undefined, host: CodexHost | undefined;
  let running: Promise<void> | undefined;
  try {
    await writeFile(join(home, "config.toml"), `model = "gpt-6-astra"
model_provider = "local"
[model_providers.local]
name = "Local bridge startup test"
base_url = "http://127.0.0.1:${address.port}/v1"
wire_api = "responses"
[features]
shell_snapshot = false
plugins = false
[analytics]
enabled = false
# What a user may have set for the tools of kaoiro (issue #2292).
[mcp_servers.kaoiro]
disabled_tools = ["hidden"]
[mcp_servers.kaoiro.env]
KAOIRO_BRIDGE_ASKS = "1"
`);
    const launcher = join(home, "delayed-bridge.mjs");
    await writeFile(launcher, `import { spawn } from "node:child_process";
await new Promise(resolve => setTimeout(resolve, 2500));
const child = spawn(process.execPath, process.argv.slice(2), { stdio: "inherit" });
child.on("exit", (code) => { process.exit(code ?? 1); });
`);
    vi.stubEnv("HOME", home); vi.stubEnv("CODEX_HOME", home);
    for (const key of ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID"]) vi.stubEnv(key, undefined);
    const delayBridge = (config: unknown) => {
      const bridge = (config as { mcp_servers: { kaoiro: { args: string[]; startup_timeout_sec: number } } }).mcp_servers.kaoiro;
      bridge.args = [launcher, ...bridge.args];
      // Keep the 30-second production default pinned separately; this real
      // timeout probe must finish before the integration test's outer deadline.
      if (timeout) bridge.startup_timeout_sec = 0.1;
    };
    const tool: ToolDescriptor = { name: "probe", description: "Probe", inputSchema: { type: "object", properties: {} },
      handler: async () => { toolCalls += 1; return { content: [{ type: "text", text: "BRIDGE_READY" }] }; } };
    {
      const start = AppServerTransport.prototype.startThread;
      const resume = AppServerTransport.prototype.resumeThread;
      vi.spyOn(AppServerTransport.prototype, "startThread").mockImplementation(function (this: AppServerTransport, options: AppServerThreadOptions = {}) {
        delayBridge(options.config); return start.call(this, options);
      });
      vi.spyOn(AppServerTransport.prototype, "resumeThread").mockImplementation(function (this: AppServerTransport, id, options: AppServerThreadOptions = {}) {
        delayBridge(options.config); return resume.call(this, id, options);
      });
      let threadId: string | undefined;
      for (let index = 1; index <= (timeout ? 1 : 2); index += 1) {
        session = await AppServerSession.create({ thread: { cwd: home, sandbox: "read-only" },
          tools: ["probe", "hidden", "ask_user_question"].map(name => ({ ...tool, name })), turnSignal: () => new AbortController().signal });
        const opening = threadId === undefined ? session.startThread() : session.resumeThread(threadId);
        if (timeout) {
          await expect(opening).rejects.toThrow(/required MCP servers failed to initialize/);
          await expect(session.startTurn({ threadId: "invalid", hostTurnToken: "blocked", input: "hello" })).rejects.toThrow("closed");
          expect(requests).toHaveLength(0); expect(toolCalls).toBe(0);
        } else {
          threadId = await opening;
          const turn = await session.startProjectedTurn({ threadId, hostTurnToken: `host-${index}`, input: "Call probe" });
          const events = [];
          for await (const event of turn.events) events.push(event);
          expect(toolCalls, JSON.stringify({ events, toolOutputs: requests.at(-1)?.input.filter(item => item.type === "custom_tool_call_output" || item.type === "function_call_output"), stderr: session.stderrTail })).toBe(index);
          expect(events.filter(e => e.kind === "result")).toEqual([
            { kind: "result", status: "completed", payload: { text: "DONE", is_error: false } },
          ]);
          expect(JSON.stringify(requests.at(-1))).toContain("BRIDGE_READY");
          // The other tools stay in scripts without the hidden one. The question is a direct tool.
          expect(JSON.stringify(requests.at(-1))).toContain("OFFERS mcp__kaoiro__probe;");
          const offered = requests.at(-1)!.input.filter(item => item.type === "additional_tools").flatMap(item => item.tools as Array<{ name: string; tools?: Array<{ name: string }> }>);
          expect(offered.filter(({ name }) => name.startsWith("mcp__")).map(({ name, tools }) => [name, tools!.map(t => t.name)])).toEqual([["mcp__kaoiro__ask", ["ask_user_question"]]]);
        }
        await session.close();
      }
    }
  } finally {
    host?.close(); await running; await session?.close();
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 90_000);
