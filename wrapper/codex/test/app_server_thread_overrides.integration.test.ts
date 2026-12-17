import "../../../scripts/test/fixtures/test-isolation.mjs";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { createServer } from "node:http";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AppServerRpc } from "../src/app_server_rpc.js";
import { AppServerSession } from "../src/app_server_session.js";

// The wrapper's own thread options must win over the Codex home, a trusted
// project and the model catalog. These cases run the real CLI: goals stay off,
// and no sub-agent tool is left when sub-agents are turned off. Codex continues
// an active goal with turns the wrapper did not start.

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

interface Tool { name?: string; type?: string; tools?: Tool[] }
interface ModelRequest {
  input: Array<Record<string, unknown>>;
  text?: { verbosity?: string };
  tools?: Tool[];
  client_metadata?: { thread_id?: string };
}

/** A local model: `reply` gives the output items of the n-th request. */
async function startModel(reply: (n: number, request: ModelRequest) => object) {
  const requests: ModelRequest[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body) as ModelRequest;
    requests.push(parsed);
    const n = requests.length;
    const item = reply(n, parsed);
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

// The config probe enables analytics. Run it only in the networkless test
// stage, in addition to disabling the exporter and isolating Codex auth.
const loopbackOnly = process.platform === "linux"
  && readdirSync("/sys/class/net").every(name => name === "lo");

it.skipIf(!loopbackOnly).each([true, false])(
  "reads the Codex home's analytics.enabled=%s through the normal spawn",
  async enabled => {
    const home = await mkdtemp(join(tmpdir(), "codex-analytics-"));
    let rpc: AppServerRpc | undefined;
    try {
      await writeFile(join(home, "config.toml"), `[analytics]
enabled = ${enabled}
[otel]
metrics_exporter = "none"
`);
      vi.stubEnv("HOME", home);
      vi.stubEnv("CODEX_HOME", home);
      for (const key of ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL",
        "OPENAI_ORG_ID", "CODEX_CHATGPT_TOKEN"]) vi.stubEnv(key, undefined);

      rpc = new AppServerRpc();
      await rpc.request("initialize", {
        clientInfo: { name: "kaoiro-analytics-config-test", version: "0" },
        capabilities: { experimentalApi: true },
      }).result;
      rpc.notify("initialized");
      const observed = await rpc.request("config/read", {
        cwd: home, includeLayers: false,
      }).result;
      expect(observed).toMatchObject({ config: { analytics: { enabled } } });
    } finally {
      await rpc?.close();
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  },
  30_000,
);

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

// Sub-agents. The plain home leaves the version to the model catalog
// (gpt-5.6-sol: 2, gpt-5.6-luna: 1, gpt-5.5: none). The asking home and its
// trusted project ask for version 2, which then applies to every model.

// How long a refused turn is watched for a child request, and how long an
// expected child is waited for.
const CHILD_WAIT_MS = 1_000;
const CHILD_DEADLINE_MS = 10_000;
// Version 1 tools are not declared; they are listed inside the exec tool.
const LIST_AND_SPAWN = `const names = ALL_TOOLS.map(tool => tool.name)
  .filter(name => /agent/.test(name) && !name.startsWith("mcp__"));
let spawned = "no tool";
if (typeof tools.multi_agent_v1__spawn_agent === "function") {
  spawned = JSON.stringify(await tools.multi_agent_v1__spawn_agent({ message: "hello" }));
}
text(JSON.stringify({ names, spawned }));`;
const V2_WITHDRAWN = /no longer available[^]*collaboration/;
const V1_WITHDRAWN = /Removed deferred tool namespaces[^]*multi_agent_v1/;

const spawnCall = (callId: string, extra: object) => ({
  type: "function_call", id: `fc_${callId}`, call_id: callId, name: "spawn_agent",
  arguments: JSON.stringify({ task_name: "a", message: "hello" }), status: "completed", ...extra,
});
/** The call that starts a child for this case while sub-agents are on:
 *  version 2 is a namespaced tool, version 1 is listed inside exec, and a
 *  model without exec (gpt-5.5) answers version 1 by namespace only. Other
 *  routes are refused even while sub-agents are on, so they prove nothing.
 *  Call ids carry the turn, because a resumed history also holds the outputs
 *  of earlier turns. */
type Route = "v2" | "exec" | "namespace";
const callFor = (turn: string, route: Route): object => route === "exec"
  ? { type: "custom_tool_call", id: `ct_${turn}`, call_id: `${turn}-call`, name: "exec", input: LIST_AND_SPAWN, status: "completed" }
  : spawnCall(`${turn}-call`, { namespace: route === "v2" ? "collaboration" : "multi_agent_v1" });

const flatNames = (tools: Tool[]): string[] => tools.flatMap(tool => tool.tools
  ? tool.tools.map(inner => `${tool.name}.${inner.name}`)
  : [tool.name ?? tool.type ?? ""]);
const subagentNames = (tools: Tool[] | undefined): string[] => flatNames(tools ?? [])
  .filter(name => /^collaboration\.|(^|\.)(spawn_agent|list_agent_models)$/.test(name));
/** Positions of the history items that declare sub-agent tools. */
const declaringItems = (request: ModelRequest): number[] => request.input.flatMap((item, index) =>
  item.type === "additional_tools" && subagentNames(item.tools as Tool[]).length > 0 ? [index] : []);
const outputOf = (request: ModelRequest, callId: string): string => {
  const item = request.input.find(entry => entry.call_id === callId && String(entry.type).endsWith("_output"));
  const output = item?.output as string | Array<{ text: string }> | undefined;
  return typeof output === "string" ? output : output?.at(-1)?.text ?? "no output";
};

type SubagentHome = "plain" | "asking" | "legacy-off";

async function makeSubagentWorkspace(modelUrl: string, variant: SubagentHome) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ao1700-subagents-")));
  const home = join(root, "home");
  const cwd = join(root, "work");
  await mkdir(home);
  await mkdir(join(cwd, ".codex"), { recursive: true });
  execFileSync("git", ["init", "--quiet"], { cwd });
  const feature = variant === "asking" ? "multi_agent_v2 = true\n" : "";
  const legacy = variant === "legacy-off" ? "multi_agent = false\n" : "";
  const agents = variant === "asking" ? "[agents]\nenabled = true\n" : "";
  await writeFile(join(home, "config.toml"), `model = "gpt-5.6-sol"
model_provider = "local"
[model_providers.local]
name = "Local integration test"
base_url = "${modelUrl}"
wire_api = "responses"
[features]
shell_snapshot = false
plugins = false
${feature}${legacy}[analytics]
enabled = false
[projects."${cwd}"]
trust_level = "trusted"
${agents}`);
  await writeFile(join(cwd, ".codex", "config.toml"), `model_verbosity = "high"
[features]
${feature}${agents}`);
  vi.stubEnv("CODEX_HOME", home);
  vi.stubEnv("HOME", home);
  for (const name of ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID"]) vi.stubEnv(name, undefined);
  return { root, cwd };
}

it.each([
  { home: "plain", name: "gpt-5.6-sol", route: "v2", withdrawn: V2_WITHDRAWN },
  { home: "plain", name: "gpt-5.6-luna", route: "exec", withdrawn: V1_WITHDRAWN },
  { home: "plain", name: "gpt-5.5", route: "namespace", withdrawn: V1_WITHDRAWN },
  { home: "asking", name: "gpt-5.6-sol", route: "v2", withdrawn: V2_WITHDRAWN },
  { home: "asking", name: "gpt-5.6-luna", route: "v2", withdrawn: V2_WITHDRAWN },
  { home: "asking", name: "gpt-5.5", route: "v2", withdrawn: null },
  ...(loopbackOnly ? [{
    home: "legacy-off", name: "gpt-5.5", route: "namespace", withdrawn: null,
  }] as const : []),
] as const)("checks sub-agent override for $name with $home settings",
  async ({ home, name, route, withdrawn }) => {
    const calls = new Map<string, object[]>();
    const model = await startModel((n, request) =>
      calls.get(request.client_metadata?.thread_id ?? "")?.shift() ?? message(n));
    const { root, cwd } = await makeSubagentWorkspace(model.url, home);
    let session: AppServerSession | undefined;

    /** One turn that makes the case's spawn call. */
    async function probe(turn: string, internalSubagents: boolean | undefined, resume?: string) {
      session = await AppServerSession.create({
        thread: { cwd, sandbox: "read-only", model: name }, turnSignal: () => null,
        ...(internalSubagents === undefined ? {} : { internalSubagents }),
      });
      const threadId = resume === undefined ? await session.startThread() : await session.resumeThread(resume);
      calls.set(threadId, [callFor(turn, route)]);
      const before = model.requests.length;
      const childRequests = () => model.requests.slice(before)
        .filter(request => request.client_metadata?.thread_id !== threadId).length;
      expect(await runTurn(session, threadId, "host")).toEqual(["completed"]);
      const expectsChild = internalSubagents === true
        || (internalSubagents === undefined && home !== "legacy-off");
      const deadline = Date.now() + (expectsChild ? CHILD_DEADLINE_MS : CHILD_WAIT_MS);
      while ((!expectsChild || childRequests() === 0) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      await session.close();
      const last = model.requests.slice(before)
        .filter(request => request.client_metadata?.thread_id === threadId).at(-1)!;
      return { threadId, last, output: outputOf(last, `${turn}-call`), childRequests: childRequests() };
    }
    type Probe = Awaited<ReturnType<typeof probe>>;

    const declaredNames = (result: Probe) => [...subagentNames(result.last.tools),
      ...declaringItems(result.last).flatMap(i => subagentNames(result.last.input[i]!.tools as Tool[]))];

    /** Positive control: the same call starts a child. */
    function expectChild(result: Probe, step: string) {
      if (route === "v2") {
        expect(declaredNames(result), `${step}: declared tools`).toContain("collaboration.spawn_agent");
        expect(result.output, `${step}: call`).toContain("task_name");
      } else if (route === "exec") {
        const listed = JSON.parse(result.output) as { names: string[]; spawned: string };
        expect(listed.names, `${step}: exec tools`).toContain("multi_agent_v1__spawn_agent");
        expect(listed.spawned, `${step}: call`).toContain("agent_id");
      } else {
        expect(result.output, `${step}: call`).toContain("agent_id");
      }
      expect(result.childRequests, `${step}: child requests`).toBeGreaterThan(0);
    }

    function expectRefused(result: Probe, step: string) {
      if (route === "exec") expect(JSON.parse(result.output), `${step}: exec tools`).toEqual({ names: [], spawned: "no tool" });
      else expect(result.output, `${step}: call`).toContain("unsupported call");
      expect(result.childRequests, `${step}: child requests`).toBe(0);
    }

    try {
      // Positive controls: explicit true, and the unset default. The first
      // thread is resumed below.
      const seed = await probe("seed", true);
      expect(seed.last.text?.verbosity, "premise: the project layer was read").toBe("high");
      expectChild(seed, "true");
      const omitted = await probe("unset", undefined);
      if (home === "legacy-off") {
        expectRefused(omitted, "unset");
        return;
      }
      expectChild(omitted, "unset");

      // A resumed thread keeps the old declaration in its history. Nothing
      // declares the tools again, and Codex withdraws them after it.
      const resumed = await probe("resumed", false, seed.threadId);
      expect(subagentNames(resumed.last.tools), "resumed: declared tools").toEqual([]);
      expect(declaringItems(resumed.last), "resumed: declarations").toHaveLength(declaringItems(seed.last).length);
      expectRefused(resumed, "resumed");
      if (withdrawn !== null) {
        const notice = resumed.last.input.findIndex(item =>
          item.role === "developer" && withdrawn.test(JSON.stringify(item.content)));
        expect(notice, "resumed: withdrawal notice").toBeGreaterThan(Math.max(-1, ...declaringItems(resumed.last)));
      }

      const fresh = await probe("new", false);
      expect(subagentNames(fresh.last.tools), "new: declared tools").toEqual([]);
      expect(declaringItems(fresh.last), "new: declarations").toEqual([]);
      expectRefused(fresh, "new");
    } finally {
      await session?.close();
      vi.unstubAllEnvs();
      await model.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 90_000);
