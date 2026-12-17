import "../../../scripts/test/fixtures/test-isolation.mjs";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AppServerRpc } from "../src/app_server_rpc.js";
import { AppServerSession } from "../src/app_server_session.js";

// Codex continues an active goal with turns the wrapper did not start. These
// cases run the real CLI: the home and a trusted project both turn goals on,
// and the wrapper's own thread options must still win.

// Long enough for a continuation to reach the model: without the override the
// first one arrived within a few seconds.
const QUIET_WINDOW_MS = 5_000;
const POLICY = { approvalPolicy: "never", approvalsReviewer: "user" };
const CALL_GOAL_TOOL = `try {
  const created = await tools.goals__create_goal({ objective: "keep going" });
  text("GOAL_CREATED " + JSON.stringify(created));
} catch (error) {
  text("GOAL_UNAVAILABLE " + error);
}`;

interface ModelRequest { input: Array<Record<string, unknown>>; text?: { verbosity?: string } }

/** A local model: `reply` gives the output items of the n-th request. */
async function startModel(reply: (n: number) => object) {
  const requests: ModelRequest[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    const n = requests.length;
    const item = reply(n);
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { id: `r${n}`, object: "response", status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: `r${n}`, object: "response", status: "completed", output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    response.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No local port");
  return {
    requests,
    url: `http://127.0.0.1:${address.port}/v1`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

const message = (n: number) => ({
  type: "message", id: `msg_${n}`, role: "assistant", status: "completed", phase: "final_answer",
  content: [{ type: "output_text", text: "DONE", annotations: [] }],
});

/** A home and a trusted project that both enable goals. `model_verbosity` is
 *  set only by the project, so a request that carries it shows that the
 *  project layer was read. */
async function makeWorkspace(modelUrl: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ao1692-goals-")));
  const home = join(root, "home");
  const cwd = join(root, "work");
  await mkdir(home);
  await mkdir(join(cwd, ".codex"), { recursive: true });
  execFileSync("git", ["init", "--quiet"], { cwd });
  await writeFile(join(home, "config.toml"), `model = "gpt-5.6-sol"
model_provider = "local"
[model_providers.local]
name = "Local integration test"
base_url = "${modelUrl}"
wire_api = "responses"
[features]
shell_snapshot = false
plugins = false
goals = true
[analytics]
enabled = false
[projects."${cwd}"]
trust_level = "trusted"
`);
  await writeFile(join(cwd, ".codex", "config.toml"), `model_verbosity = "high"
[features]
goals = true
`);
  vi.stubEnv("CODEX_HOME", home);
  vi.stubEnv("HOME", home);
  for (const name of ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID"]) vi.stubEnv(name, undefined);
  return { root, cwd };
}

/** Returns as soon as the model got more than `expected` requests, or after
 *  the quiet window. */
async function requestCountAfterQuietWindow(requests: ModelRequest[], expected: number): Promise<number> {
  const deadline = Date.now() + QUIET_WINDOW_MS;
  while (requests.length <= expected && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return requests.length;
}

async function runTurn(session: AppServerSession, threadId: string, token: string): Promise<string[]> {
  const turn = await session.startProjectedTurn({ threadId, hostTurnToken: token, input: "go" });
  const results: string[] = [];
  for await (const event of turn.events) {
    if (event.kind === "result") results.push(event.status);
  }
  return results;
}

it("offers no goal tool and starts no turn by itself on a new thread", async () => {
  const model = await startModel(n => n === 1
    ? { type: "custom_tool_call", id: "fc_1", call_id: "call_1", name: "exec", input: CALL_GOAL_TOOL, status: "completed" }
    : message(n));
  const { root, cwd } = await makeWorkspace(model.url);
  let session: AppServerSession | undefined;
  try {
    session = await AppServerSession.create({ thread: { cwd, sandbox: "read-only" }, turnSignal: () => null });
    const threadId = await session.startThread();
    expect(await runTurn(session, threadId, "host-1")).toEqual(["completed"]);
    expect(await requestCountAfterQuietWindow(model.requests, 2)).toBe(2);
    expect(session.foreignTurn).toBeUndefined();
    const output = model.requests[1]!.input.find(item => item.type === "custom_tool_call_output");
    expect(JSON.stringify(output)).toContain("GOAL_UNAVAILABLE");
    expect(model.requests[0]!.text?.verbosity, "premise: the project layer was read").toBe("high");
  } finally {
    await session?.close();
    vi.unstubAllEnvs();
    await model.close();
    await rm(root, { recursive: true, force: true });
  }
}, 90_000);

it("does not continue a stored active goal when the thread is resumed", async () => {
  const model = await startModel(message);
  const { root, cwd } = await makeWorkspace(model.url);
  let session: AppServerSession | undefined;
  let seed: AppServerRpc | undefined;
  try {
    let completed: () => void = () => {};
    const done = new Promise<void>(resolve => { completed = resolve; });
    seed = new AppServerRpc({ onNotification: event => { if (event.method === "turn/completed") completed(); } });
    await seed.request("initialize", { clientInfo: { name: "ao1692-seed", version: "0" }, capabilities: { experimentalApi: true } }).result;
    seed.notify("initialized");
    const started = await seed.request("thread/start", { ...POLICY, cwd, sandbox: "read-only" }).result as { thread: { id: string } };
    const threadId = started.thread.id;
    await seed.request("turn/start", { ...POLICY, threadId, input: [{ type: "text", text: "go", text_elements: [] }] }).result;
    await done;
    await seed.request("thread/goal/set", { threadId, objective: "keep going", status: "active" }).result;
    const stored = await seed.request("thread/goal/get", { threadId }).result as { goal: { status: string } };
    expect(stored.goal.status, "premise: an active goal is stored on this thread").toBe("active");
    await seed.close();
    seed = undefined;
    // A request the seed process sent just before it was stopped may still land.
    await new Promise(resolve => setTimeout(resolve, 500));

    session = await AppServerSession.create({ thread: { cwd, sandbox: "read-only" }, turnSignal: () => null });
    const before = model.requests.length;
    expect(await session.resumeThread(threadId)).toBe(threadId);
    expect(await requestCountAfterQuietWindow(model.requests, before)).toBe(before);
    expect(session.foreignTurn).toBeUndefined();

    expect(await runTurn(session, threadId, "host-2")).toEqual(["completed"]);
    expect(model.requests).toHaveLength(before + 1);
    expect(model.requests[before]!.text?.verbosity, "premise: the project layer was read").toBe("high");
  } finally {
    await seed?.close();
    await session?.close();
    vi.unstubAllEnvs();
    await model.close();
    await rm(root, { recursive: true, force: true });
  }
}, 90_000);
