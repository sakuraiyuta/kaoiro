import "../../../scripts/test/fixtures/test-isolation.mjs";
// Issue #2294 on the pinned Claude CLI: an input that waits while a background
// command completes must reach the CLI after the notification turn. Only the
// Anthropic API is a loopback fixture.
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AgentHost } from "../src/host.js";
import { readRequestBody } from "./fixtures/read_request_body.js";

it.each(["completion first", "input first"])("gives the notification its own turn before the next input (%s)", async order => {
  const root = await mkdtemp(join(tmpdir(), "kaoiro-notification-wait-")), seen: string[] = [], warnings: string[] = [];
  let release: (() => void) | undefined, started = false, completed = false, ends = 0;
  const provider = createServer(async (request, response) => {
    const raw = await readRequestBody(request); if (raw === undefined) return;
    if (!request.url?.startsWith("/v1/messages") || request.url.includes("count_tokens")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(request.url?.includes("count_tokens") ? '{"input_tokens":10}' : "{}"); return;
    }
    const body = JSON.parse(raw), text = JSON.stringify(body.messages);
    // The CLI may add its own context after the input, so take the latest marker.
    seen.push(["tool_result", "<task-notification>", "OP-START", "OP-HOLD", "OP-NEXT"]
      .reduce((a, b) => text.lastIndexOf(b) > text.lastIndexOf(a) ? b : a));
    const command = `while [ ! -f ${join(root, "go")} ]; do sleep 0.05; done`;
    const use = seen.at(-1) === "OP-START" ? { command, description: "fixture", run_in_background: true } : undefined;
    const emit = (type: string, data = {}) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    const finish = () => {
      if (response.headersSent) return;
      response.writeHead(200, { "content-type": "text/event-stream" });
      emit("message_start", { message: { id: `msg_${seen.length}`, type: "message", role: "assistant", model: body.model,
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
      emit("content_block_start", { index: 0, content_block: use ? { type: "tool_use", id: "toolu_bg", name: "Bash", input: {} } : { type: "text", text: "" } });
      emit("content_block_delta", { index: 0, delta: use
        ? { type: "input_json_delta", partial_json: JSON.stringify(use) } : { type: "text_delta", text: "ANSWER" } });
      emit("content_block_stop", { index: 0 });
      emit("message_delta", { delta: { stop_reason: use ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } });
      emit("message_stop"); response.end();
    };
    if (seen.at(-1) === "OP-HOLD") release = finish; else finish();
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const port = (provider.address() as { port: number }).port;
  const host = new AgentHost({ agent_id: "test.native", persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P",
    server_url: "ws://unused", model: "claude-haiku-4-5-20251001" }, {
    onState: () => {}, warn: line => warnings.push(line), nativeContinuations: true, decidePermission: () => ({ allow: true }),
    onTask: ({ payload }) => { const { status } = payload as { status?: string }; started = true; completed ||= status === "completed"; },
    onTurnEnd: () => { ends++; },
    queryOptions: { cwd: root, settingSources: [], env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, CLAUDE_CONFIG_DIR: join(root, "config"),
      ANTHROPIC_API_KEY: "placeholder", ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } },
  });
  const check = (fn: () => void) => vi.waitFor(fn, { timeout: 15_000, interval: 10 });
  const running = host.run();
  try {
    void host.send("OP-START"); await check(() => expect({ started, ends }).toEqual({ started: true, ends: 1 }));
    void host.send("OP-HOLD"); await check(() => expect(release).toBeDefined());
    if (order === "input first") void host.send("OP-NEXT");
    await writeFile(join(root, "go"), ""); await check(() => expect(completed).toBe(true));
    if (order === "completion first") void host.send("OP-NEXT");
    release!();
    await check(() => expect(seen).toContain("OP-NEXT"));
    await check(() => expect(ends).toBe(3));
    expect(seen).toEqual(["OP-START", "tool_result", "OP-HOLD", "<task-notification>", "OP-NEXT"]);
    expect(host.state).toBe("waiting_input");
    expect(warnings.filter(line => line.includes("admission stopped"))).toEqual([]);
  } finally {
    await writeFile(join(root, "go"), ""); release?.(); host.close(); await running; provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
