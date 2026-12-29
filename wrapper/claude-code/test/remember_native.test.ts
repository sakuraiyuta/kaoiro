import "../../../scripts/test/fixtures/test-isolation.mjs";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile }
  from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { phoenixLoopback } from "./fixtures/phoenix_loopback.js";
import { readRequestBody } from "./fixtures/read_request_body.js";

it("limits remembered permissions in the built CLI", async () => {
  const built = (name: string) =>
    import(/* @vite-ignore */
      new URL("../dist/" + name + ".js", import.meta.url).href);
  const { runClaudeCli }: typeof import("../src/cli.js") = await built("cli");
  const { AgentHost }: typeof import("../src/host.js") = await built("host");
  const root = await mkdtemp(join(tmpdir(), "remember-"));
  const home = join(root, "home"), cwd = join(root, "proj");
  const alias = join(root, "home-link");
  const config = join(home, ".claude"), outside = join(root, "outside");
  for (const dir of [config, join(cwd, ".claude"), outside]) {
    await mkdir(dir, { recursive: true });
  }
  const settings = [join(config, "settings.json"),
    join(cwd, ".claude/settings.json"),
    join(cwd, ".claude/settings.local.json")];
  for (const file of settings) await writeFile(file, "{}\n");
  const hashes = () => Promise.all(settings.map(async file =>
    createHash("sha256").update(await readFile(file)).digest("hex")));
  const before = await hashes();
  await symlink(home, alias);
  await writeFile(join(home, "notes.txt"), "home-data");
  await writeFile(join(outside, "file"), "outside-data");
  await writeFile(join(root, "parent"), "parent-data");
  await writeFile(join(cwd, "s.js"), 'console.log("ran-node")');
  await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "test",
    scripts: { build: "echo ran-build", other: "echo ran-other" } }));

  // Issue exactly one fixed call per marked prompt (including Agent prompts).
  // A returned tool_result distinguishes "no prompt" from a skipped call.
  const calls = new Map<string, { name: string; input: object }>();
  const results = new Map<string, any>();
  let serial = 0;
  const provider = createServer(async (req, res) => {
    const raw = await readRequestBody(req);
    if (raw === undefined) return;
    if (!req.url?.startsWith("/v1/messages") ||
        req.url.includes("count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"input_tokens":10}'); return;
    }
    const body = JSON.parse(raw), id = "msg_" + ++serial;
    const blocks = body.messages.filter((m: any) => m.role === "user")
      .flatMap((m: any) => Array.isArray(m.content)
        ? m.content : [{ text: m.content }]);
    for (const b of blocks) {
      if (b.type === "tool_result") results.set(b.tool_use_id, b);
    }
    const key = blocks.map((b: any) => b.text).join(" ")
      .match(/probeCall\d+/g)?.at(-1);
    const call = key && body.tools?.length > 1 && calls.get(key);
    if (body.stream && call) calls.delete(key);
    const send = (type: string, data: object) =>
      res.write(`event: ${type}\n` +
        `data: ${JSON.stringify({ type, ...data })}\n\n`);
    const message = { id, type: "message", role: "assistant", model: body.model,
      content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 0 } };
    if (!body.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...message, stop_reason: "end_turn",
        content: [{ type: "text", text: "done" }] })); return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    send("message_start", { message });
    send("content_block_start", { index: 0, content_block: call
      ? { type: "tool_use", id: key, name: call.name, input: {} }
      : { type: "text", text: "" } });
    send("content_block_delta", { index: 0, delta: call
      ? { type: "input_json_delta", partial_json: JSON.stringify(call.input) }
      : { type: "text_delta", text: "done" } });
    send("content_block_stop", { index: 0 });
    send("message_delta", { delta: {
      stop_reason: call ? "tool_use" : "end_turn",
      stop_sequence: null }, usage: { output_tokens: 5 } });
    send("message_stop", {}); res.end();
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const port = (provider.address() as { port: number }).port;
  let host!: InstanceType<typeof AgentHost>, remember = false;
  const asks: any[] = [], history: string[] = [];
  const wire = await phoenixLoopback(() => ({}), (event, envelope: any) => {
    if (event !== "envelope") return {};
    const p = envelope.payload;
    if (envelope.type === "permission_request") {
      asks.push(p);
      wire.push("permission_decision", { request_id: p.request_id,
        allow: remember && !!p.remember,
        remember: remember ? p.remember?.id : undefined });
    }
    if (envelope.type === "log" && p.text?.startsWith("Permission for")) {
      history.push(p.text);
    }
    return {};
  });
  vi.stubEnv("HOME", alias);
  const running = runClaudeCli({
    parseCliArgs: () => ({ configPath: "native" }),
    loadConfig: () => ({ agent_id: "sender", display_name: "Sender", cwd,
      persona: { id: "p", name: "P", sprite_set: "p" },
      server_url: wire.url, allowed_tools: [], model: "claude-opus-5-6" }),
    createHost: (cfg, options) => host = new AgentHost(cfg, { ...options,
      queryOptions: { ...options.queryOptions, cwd,
        settingSources: ["user", "project", "local"],
        env: { PATH: process.env.PATH, HOME: alias, TMPDIR: root,
          CLAUDE_CONFIG_DIR: config, ANTHROPIC_API_KEY: "loopback-placeholder",
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
          HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1",
          ENABLE_TOOL_SEARCH: "false",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      } }),
  });
  const register = (name: string, input: object) => {
    const key = "probeCall" + ++serial;
    calls.set(key, { name, input }); return key;
  };
  async function probe(name: string, input: object, expected: string,
    output?: string, child = false) {
    const key = register(name, input), label = JSON.stringify({ name, input });
    const text = child ? register("Agent", { description: "probe",
      prompt: key, subagent_type: "general-purpose",
      run_in_background: false }) : key;
    asks.length = 0;
    remember = !["once", "ask", "run"].includes(expected);
    wire.push("instruction", { version: "0", text, delivery_intent: "normal" });
    await vi.waitFor(() => expect(results.has(text), label).toBe(true),
      { timeout: 20_000 });
    expect(results.has(key), label).toBe(true);
    expect(asks.map(p => p.tool_name), label)
      .toEqual(expected === "run" ? [] : [name]);
    if (expected === "once") expect(asks[0].remember, label).toBeUndefined();
    if (name === "Monitor") expect(results.get(key).is_error).not.toBe(true);
    if (remember) expect(asks[0].remember?.allows[0].match, label)
      .toBe(expected);
    if (output) expect(JSON.stringify(results.get(key).content), label)
      .toContain(output);
  }
  try {
    await vi.waitFor(() => expect(wire.joins).toBe(1));
    wire.push("persona_prompt", { prompt: "Native loopback measurement." });
    await vi.waitFor(() => expect(host?.state).toBe("idle"), { timeout: 5000 });
    const bash = (command: string, how: string, output?: string, sub = false) =>
      probe("Bash", { command }, how, output, sub);
    await bash("npm run build", "prefix", "ran-build", true);
    expect(await hashes(), "settings changed").toEqual(before);
    await bash("npm run other", "run", "ran-other");
    await bash("npm run other", "run", "ran-other", true);
    await bash("node s.js", "exact", "ran-node");
    await bash("timeout 5 node s.js", "run", "ran-node");
    await bash("echo x | node s.js", "run", "ran-node");
    await bash("node s.js extra", "ask");
    await bash("node s*.js", "once");
    await probe("Write", { file_path: join(cwd, "new"), content: "x" }, "once");
    for (let i = 0; i < 2; i++) {
      await probe("mcp__kaoiro__send_to_agent",
        { to: "receiver", kind: "inform", body: "probe" }, "once");
    }
    await probe("Read", { file_path: join(home, "notes.txt") }, "once");
    await probe("Read", { file_path: join(outside, "file") }, "directory");
    await bash("cat " + join(outside, "file"), "run", "outside-data");
    await probe("Read", { file_path: join(root, "parent") }, "ask");
    await probe("WebSearch", { query: "query one" }, "any");
    await probe("WebSearch", { query: "query two" }, "run");
    const fetch = (url: string, how: string) =>
      probe("WebFetch", { url, prompt: "page" }, how);
    await fetch("https://example.invalid/a", "domain");
    await fetch("https://example.invalid/b", "run");
    await fetch("https://other.invalid/a", "ask");
    await probe("Monitor", { command: "npm run other", description: "probe",
      timeout_ms: 1000, persistent: false }, "run");
    expect(await hashes()).toEqual(before);
    expect(history).toEqual(["commands", "commands", "reading files",
      "web search", "web pages"].map(kind =>
      "Permission for the rest of this session was chosen: " + kind));
  } finally {
    vi.unstubAllEnvs();
    host?.close(); await running; await wire.close();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 90_000);
