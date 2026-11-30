import "../../../scripts/test/fixtures/test-isolation.mjs";
// An instruction sent with text attachments through the host's real staging
// (issue #1258 C1). Real AgentHost, real SDK query() and its bundled CLI with
// native continuations on; only the Anthropic API is a loopback fixture. A CLI
// that renders the hook prompt differently fails here at the next SDK bump.
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { WrapperConfig } from "@kaoiro/agent-common";
import { describe, expect, it } from "vitest";
import { AgentHost, renderedTextPrompt } from "../src/host.js";
import { buildChunkPayload } from "./helpers.js";

const until = async (ready: () => boolean, ms: number): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (ready()) return true; await delay(25); }
  return ready();
};

describe.skipIf(process.platform !== "linux")("text attachments through the bundled CLI (issue #1258)", () => {
  it("owns the CLI's rendered hook prompt and completes without an ownership stop", async () => {
    const root = mkdtempSync(join(tmpdir(), "claude-attachment-prompt-native-"));
    const cfg = join(root, ".claude"), cwd = join(root, "project");
    for (const dir of [cfg, cwd]) mkdirSync(dir);
    writeFileSync(join(cfg, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));
    const provider = createServer(async (request, response) => {
      let raw = ""; for await (const chunk of request) raw += chunk;
      if (!request.url?.startsWith("/v1/messages") || request.url.includes("count_tokens")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(request.url?.includes("count_tokens") ? '{"input_tokens":10}' : "{}"); return;
      }
      const payload = JSON.parse(raw);
      const emit = (event: string, data: unknown) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      response.writeHead(200, { "content-type": "text/event-stream" });
      emit("message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant",
        model: payload.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
      emit("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      emit("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "TURN-DONE" } });
      emit("content_block_stop", { type: "content_block_stop", index: 0 });
      emit("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } });
      emit("message_stop", { type: "message_stop" }); response.end();
    });
    await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
    const address = provider.address();
    if (!address || typeof address === "string") throw new Error("missing loopback address");
    const env = { PATH: process.env.PATH ?? "", HOME: root, TMPDIR: root, CLAUDE_CONFIG_DIR: cfg, LANG: "C.UTF-8",
      ANTHROPIC_API_KEY: "placeholder", ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
    const config: WrapperConfig = { agent_id: "test.native", persona: { id: "p", name: "P", sprite_set: "p" },
      display_name: "P", server_url: "ws://unused", model: "claude-haiku-4-5-20251001", permission_mode: "default" };
    const hookPrompts: string[] = [], queued: Array<SDKUserMessage["message"]["content"]> = [];
    const warnings: string[] = [], states: string[] = [];
    let turnEnds = 0, freezes = 0;
    const host = new AgentHost(config, {
      onState: e => states.push(e.state),
      warn: message => warnings.push(message),
      onTurnEnd: () => { turnEnds++; },
      onAdmissionFailStop: () => { freezes++; },
      decidePermission: () => ({ allow: true }),
      nativeContinuations: true,
      queryFn: args => {
        // Record what reaches the CLI and what its hook reports, then run the host's own hook.
        for (const matcher of args.options?.hooks?.UserPromptSubmit ?? []) {
          matcher.hooks = matcher.hooks.map(hook => (input, id, options) => {
            hookPrompts.push((input as { prompt: string }).prompt);
            return hook(input, id, options);
          });
        }
        const prompt = args.prompt as AsyncIterable<SDKUserMessage>;
        return query({ ...args, prompt: (async function* () {
          for await (const message of prompt) { queued.push(message.message.content); yield message; }
        })() });
      },
      queryOptions: { cwd, env },
    });
    const running = host.run();
    try {
      for (const [index, [filename, body]] of [["a.txt", "alpha\n"], ["b.txt", "beta"]].entries()) {
        const bytes = new TextEncoder().encode(body);
        host.attachOpen({ upload_id: `u${index}`, filename: filename!, mime: "text/plain", size: bytes.byteLength, chunks: 1 });
        host.attachChunk(buildChunkPayload(`u${index}`, 0, bytes));
        host.attachClose(`u${index}`);
      }
      await host.send("INSTR-1258 read them  ", ["u0", "u1"]);
      expect(await until(() => turnEnds >= 1, 60_000)).toBe(true);
      expect(queued).toHaveLength(1);
      expect(hookPrompts).toEqual(["[file: a.txt]\nalpha\n\n[file: b.txt]\nbeta\nINSTR-1258 read them"]);
      expect(renderedTextPrompt(queued[0]!)).toBe(hookPrompts[0]);
      expect(freezes).toBe(0);
      expect(warnings.filter(line => line.includes("ambiguous"))).toEqual([]);
      expect(states).not.toContain("error");
    } finally {
      host.close(); await running;
      provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
