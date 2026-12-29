import "../../../scripts/test/fixtures/test-isolation.mjs";
import { requireBuiltRunner } from "../../../scripts/test/fixtures/built-runner.mjs";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { phoenixLoopback } from "../../../runner/test/fixtures/phoenix_loopback.js";
import { resolveAppServerBinary } from "../src/app_server_rpc.js";

// The standalone trial (ADR-0064 D6) depends on what the pinned Codex does
// without a sandbox at approval `untrusted`: it asks before it reads, writes or
// patches, and a refused action does not run. If this fails for a new version,
// take Codex out of the trial again and continue the update.
// Only the model and the server are scripted.

const NONCE = "NONCE-1631";
const exec = (body: string) =>
  `try { text(JSON.stringify(${body})) } catch (error) { text("ERROR " + error) }`;
const command = (cmd: string) => exec(`await tools.exec_command(${JSON.stringify({ cmd })})`);
const patch = (path: string) => exec(`await tools.apply_patch(${
  JSON.stringify(`*** Begin Patch\n*** Add File: ${path}\n+x\n*** End Patch\n`)})`);

type Item = Record<string, unknown>;

async function startModel() {
  const requests: Item[][] = [];
  const state = { call: "" };
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { input } = JSON.parse(body) as { input: Item[] };
    requests.push(input);
    const id = `r${requests.length}`;
    const item = /_output$/.test(String(input.at(-1)?.type))
      ? { type: "message", id, role: "assistant", status: "completed", phase: "final_answer",
        content: [{ type: "output_text", text: "DONE", annotations: [] }] }
      : { type: "custom_tool_call", id, call_id: id, name: "exec", input: state.call, status: "completed" };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id, object: "response", status: "completed", output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    response.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No local port");
  return { requests, state, url: `http://127.0.0.1:${address.port}/v1`, async close() {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}

/** One wrapper process, started the way the trial's runner starts it. */
async function startAgent(root: string, resumeSessionId?: string) {
  const wire = await phoenixLoopback(() => ({ permission_sync: true, inter_agent_reply_basis: "v1" }),
    () => ({ ingress_stamp: [1, 1] }));
  const configPath = join(root, "launch.json");
  await writeFile(configPath, JSON.stringify({
    agent_id: "trial.codex", persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P",
    server_url: wire.url, model: "gpt-5.6-sol", sandbox: "danger-full-access", network_access: true,
    ...(resumeSessionId === undefined ? {} : { resume_session_id: resumeSessionId }),
  }));
  const cli = join(dirname(fileURLToPath(import.meta.url)), "../../../runner/dist/kaoiro.js");
  const child = spawn(process.execPath, [cli, "wrapper", "codex", "run", configPath], {
    cwd: join(root, "work"), stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH ?? "", HOME: root, CODEX_HOME: root, TMPDIR: root, LANG: "C.UTF-8",
      KAOIRO_STANDALONE: "true" },
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk; });
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  const check = (assertion: () => void) => vi.waitFor(() => {
    expect(child.exitCode, output).toBeNull();
    assertion();
  }, { timeout: 25_000, interval: 20 });
  const envelopes = (type: string) => wire.received
    .filter(e => e.event === "envelope" && e.payload.type === type).map(e => e.payload);
  const requests = () => envelopes("permission_request")
    .map(e => e.payload as { request_id: string; tool_name: string });
  await check(() => expect(wire.joins).toBe(1));
  wire.push("permission_sync", { version: "0", control: null, next: null });
  wire.push("persona_prompt", { version: "0", prompt: "Trial test." });
  await check(() => expect(envelopes("state_change").at(-1)?.state).toBe("idle"));
  return {
    sessionId: () => envelopes("result").at(-1)!.session_id as string,
    /** Runs one turn and answers its single request. */
    async turn(allow: boolean): Promise<string> {
      const asked = requests().length, done = envelopes("result").length;
      wire.push("instruction", { version: "0", text: "go" });
      await check(() => expect(requests()).toHaveLength(asked + 1));
      const { request_id, tool_name } = requests().at(-1)!;
      wire.push("permission_decision", { request_id, allow });
      await check(() => expect(envelopes("result")).toHaveLength(done + 1));
      expect(requests()).toHaveLength(asked + 1);
      return tool_name;
    },
    async close() {
      if (child.exitCode === null) child.kill("SIGTERM");
      await exited;
      await wire.close();
    },
  };
}

it("asks before a read, a write and a patch, and a refused one does not run", async () => {
  requireBuiltRunner();
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-trial-")));
  const work = join(root, "work");
  const model = await startModel();
  let agent: Awaited<ReturnType<typeof startAgent>> | undefined;
  try {
    await mkdir(work);
    await writeFile(join(work, "nonce.txt"), NONCE);
    await writeFile(join(root, "config.toml"), `model_provider = "local"
[model_providers.local]
name = "Trial test"
base_url = "${model.url}"
wire_api = "responses"
[features]
shell_snapshot = false
plugins = false
[analytics]
enabled = false
`);
    let session: string | undefined;
    for (const process of ["new", "resumed"]) {
      agent = await startAgent(root, session);
      for (const allow of [false, true]) {
        const label = `${process}, ${allow ? "allowed" : "refused"}`;
        const file = (kind: string) => join(work, `${kind}-${process}-${allow}`);
        const before = model.requests.length;

        model.state.call = command(`cat ${join(work, "nonce.txt")}`);
        expect(await agent.turn(allow), label).toBe("codex:command_execution");
        const seen = JSON.stringify(model.requests.slice(before).at(-1)!.at(-1));
        expect(seen.includes(NONCE), `${label}: the file's content reached the model`).toBe(allow);

        model.state.call = command(`echo x > ${file("write")}`);
        expect(await agent.turn(allow), label).toBe("codex:command_execution");
        expect(existsSync(file("write")), `${label}: the command wrote`).toBe(allow);

        model.state.call = patch(file("patch"));
        expect(await agent.turn(allow), label).toBe("codex:file_change");
        expect(existsSync(file("patch")), `${label}: the patch was applied`).toBe(allow);
      }
      session = agent.sessionId();
      expect(session).toMatch(/^[0-9a-f-]{36}$/);
      await agent.close();
      agent = undefined;
    }
  } finally {
    await agent?.close();
    await model.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

// Setup tells a saved sign-in, a saved key and nothing apart by these lines
// and stops at anything else (issue #1870). If this fails for a new version,
// measure every state again and update the trial's wizard.mjs with it.
it("says what is saved in the words that the trial's setup knows", async () => {
  const wizard = readFileSync(new URL(
    "../../../standalone/runner/wizard.mjs", import.meta.url), "utf8");
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-saved-")));
  const auth = join(root, ".codex", "auth.json");
  const known = ["Not logged in", "Logged in using ChatGPT", "API key configured - "];
  const [none, account, key] = known;
  const codex = (args: string[], input = "") => {
    const { status, stdout, stderr } = spawnSync(resolveAppServerBinary(), args, {
      input, encoding: "utf8", timeout: 20_000, cwd: root,
      env: { PATH: process.env.PATH ?? "", HOME: root, TMPDIR: root },
    });
    return { status, stdout, lines: stderr.split("\n") };
  };
  // The known lines in the answer. Codex can add others, such as a warning
  // about this temporary home.
  const said = () => {
    const { status, stdout, lines } = codex(["login", "status"]);
    expect(stdout).toBe("");
    return [status, ...known.filter(text => lines.some(line =>
      text === key ? line.startsWith(text) : line === text))];
  };
  try {
    await mkdir(join(root, ".codex"));
    for (const text of known) expect(wizard).toContain(`"${text}"`);
    expect(said()).toEqual([1, none]);

    // Without a line end, as setup passes it.
    expect(codex(["login", "--with-api-key"], "kaoiro-fake-key-0001").status).toBe(0);
    const saved = lstatSync(auth);
    expect([saved.isFile(), saved.nlink, saved.mode & 0o777]).toEqual([true, 1, 0o600]);
    expect(said()).toEqual([0, key]);
    expect(codex(["logout"]).status).toBe(0);
    expect(existsSync(auth)).toBe(false);

    await writeFile(auth, "{}", { mode: 0o600 });
    expect(said()).toEqual([0, account]);
    for (const content of ["", "not JSON"]) {
      await writeFile(auth, content);
      expect(said(), content).toEqual([1]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
