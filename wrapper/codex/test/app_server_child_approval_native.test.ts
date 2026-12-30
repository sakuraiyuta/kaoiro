import "../../../scripts/test/fixtures/test-isolation.mjs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AppServerSession } from "../src/app_server_session.js";
import { resolveAppServerBinary } from "../src/app_server_rpc.js";

it.each([
  ["v1", "accept"], ["v1", "decline"], ["v2", "accept"], ["v2", "decline"],
  ["v1", "interrupt"], ["v2", "interrupt"], ["v1", "close"], ["v1", "complete"],
] as const)("native %s child %s", async (version, action) => {
  const root = await mkdtemp(join(tmpdir(), "momo-child-approval-"));
  const home = join(root, "home"), cwd = join(root, "work");
  await mkdir(home); await mkdir(cwd);
  let parent = "", childId = "", parentCalls = 0, childCalls = 0;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const events: Array<{ method: string; thread?: string; status?: string }> = [];
  const shown: string[] = [];
  const commands: Array<{ status: string; exitCode: number | null }> = [];
  const server = createServer(async (request, response) => {
    let body = ""; for await (const part of request) body += part;
    const data = JSON.parse(body), isParent = data.client_metadata?.thread_id === parent;
    const n = isParent ? ++parentCalls : ++childCalls;
    if (isParent && n > 1) await ready;
    let item: object;
    if (isParent && n === 1) item = version === "v2" ? {
      type: "function_call", id: "f1", call_id: "c1", name: "spawn_agent",
      namespace: "collaboration", arguments: JSON.stringify({ task_name: "probe", message: "go" }), status: "completed",
    } : { type: "custom_tool_call", id: "f1", call_id: "c1", name: "exec", status: "completed",
      input: 'text(JSON.stringify(await tools.multi_agent_v1__spawn_agent({message:"go"})))' };
    else if (!isParent && n === 1) item = { type: "custom_tool_call", id: "f2", call_id: "c2", name: "exec",
      status: "completed", input: 'text(await tools.exec_command({cmd:"printf ok",sandbox_permissions:"require_escalated",justification:"probe"}))' };
    else if (isParent && n === 2 && action === "close") item = {
      type: "custom_tool_call", id: "f3", call_id: "c3", name: "exec", status: "completed",
      input: `text(await tools.multi_agent_v1__close_agent({target:${JSON.stringify(childId)}}))`,
    };
    else item = { type: "message", id: `m${n}`, role: "assistant", status: "completed", phase: "final_answer",
      content: [{ type: "output_text", text: "done", annotations: [] }] };
    const result = { id: `r-${isParent ? "p" : "c"}-${n}`, object: "response", status: "completed",
      output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { ...result, status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
      { type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response: result },
    ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    response.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw Error("port");
  const model = version === "v1" ? "gpt-5.6-luna" : "gpt-5.6-sol";
  await writeFile(join(home, "config.toml"), `model = "${model}"
model_provider = "local"
[model_providers.local]
name = "fixture"
base_url = "http://127.0.0.1:${address.port}/v1"
wire_api = "responses"
[features]
shell_snapshot = false
plugins = false
[analytics]
enabled = false
[otel]
metrics_exporter = "none"
`);
  vi.stubEnv("HOME", home); vi.stubEnv("CODEX_HOME", home);
  for (const key of ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID", "CODEX_CHATGPT_TOKEN"]) vi.stubEnv(key, undefined);
  let session: AppServerSession | undefined;
  try {
    session = await AppServerSession.create({ thread: { cwd, model, sandbox: "read-only" }, internalSubagents: true,
      turnSignal: () => null, approvals: { deadlineMs: null, decide: (name, _input, signal, options) => {
        shown.push(name);
        if (action === "accept" || action === "decline") {
          const decision = { cause: "operator" as const, allow: action === "accept" };
          options.onSettled?.(decision); release(); return Promise.resolve(decision);
        }
        release();
        if (action === "interrupt") queueMicrotask(() => { session?.abortApprovals("tok"); void session?.interrupt("tok"); });
        return new Promise(resolve => signal.addEventListener("abort", () => resolve({ cause: "aborted", allow: false }), { once: true }));
      } }, transport: { spawnChild: () => {
        const child = spawn(resolveAppServerBinary(), ["--config", 'approvals_reviewer="user"',
          "--config", 'approval_policy="never"', "app-server", "--listen", "stdio://"], { stdio: ["pipe", "pipe", "pipe"] });
        let buffer = "";
        child.stdout.on("data", chunk => { buffer += chunk.toString(); let index;
          while ((index = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
            const msg = JSON.parse(line), item = msg.params?.item;
            if (msg.params?.threadId === parent && item?.type === "collabAgentToolCall" && item.tool === "spawnAgent")
              childId = item.receiverThreadIds?.[0] ?? childId;
            if (msg.params?.threadId === parent && item?.type === "subAgentActivity" && item.kind === "started") childId = item.agentThreadId;
            if (msg.method === "item/completed" && item?.type === "commandExecution")
              commands.push({ status: item.status, exitCode: item.exitCode });
            if (msg.method) events.push({ method: msg.method, thread: msg.params?.threadId, status: msg.params?.turn?.status });
          }
        });
        return child;
      } } });
    parent = await session.startThread();
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    expect(session.version).toBe(pkg.dependencies["@openai/codex"]);
    const turn = await session.startTurn({ threadId: parent, hostTurnToken: "tok", input: "go",
      settings: { permission: { sandbox: "read-only", networkAccess: false, approval: "untrusted" } } });
    const draining = (async () => { for await (const _ of turn.events) { /* drain */ } })();
    await vi.waitFor(() => {
      expect(shown).toEqual(["codex:subagent:command_execution"]);
      expect(events.some(e => e.method === "serverRequest/resolved" && e.thread === childId)).toBe(true);
      expect(events.some(e => e.method === "turn/completed" && e.thread === childId)).toBe(true);
      if (action === "interrupt") expect(events).toContainEqual(expect.objectContaining({ method: "turn/completed", thread: parent, status: "interrupted" }));
    }, { timeout: 60_000, interval: 50 });
    if (action === "accept") expect(commands).toContainEqual({ status: "completed", exitCode: 0 });
    if (action === "decline" || action === "complete") expect(commands).toContainEqual({ status: "declined", exitCode: null });
    await draining;
  } finally {
    await session?.close(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true });
  }
}, 90_000);
