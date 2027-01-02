import "../../../scripts/test/fixtures/test-isolation.mjs";
// issue #2289 against the pinned CLI: one notice for a push that the CLI did
// not read, and none for a push that it read after the host had closed.
import { createServer } from "node:http";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { DeliveryPolicyController } from "@kaoiro/wrapper-core";
import { formatOperatorFoldText } from "../src/fold_text.js";
import { AgentHost } from "../src/host.js";
import { readRequestBody } from "./fixtures/read_request_body.js";

it.each([["the CLI dies", "kill -KILL $PPID", false], ["the host closes", "true", true]])("%s", async (_name, last, read) => {
  const root = await mkdtemp(join(tmpdir(), "kaoiro-unread-push-")), at = (file: string) => join(root, file), errors: unknown[] = [];
  const command = `touch ${at("run")}; while [ ! -f ${at("go")} ]; do sleep 0.05; done; ${last}`;
  let seen = false;
  const provider = createServer(async (req, res) => {
    const raw = await readRequestBody(req); if (raw === undefined) return;
    if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) { res.end('{"input_tokens":10}'); return; }
    const tool = !raw.includes('"tool_result"'); seen ||= raw.includes("PUSHED");
    const emit = (type: string, data = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    res.writeHead(200, { "content-type": "text/event-stream" });
    emit("message_start", { message: { id: `msg_${tool}`, type: "message", role: "assistant", model: "m", content: [], usage: { input_tokens: 10, output_tokens: 0 } } });
    emit("content_block_start", { index: 0, content_block: tool ? { type: "tool_use", id: "toolu_1", name: "Bash", input: {} } : { type: "text", text: "" } });
    emit("content_block_delta", { index: 0, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify({ command, description: "x" }) }
      : { type: "text_delta", text: "ok" } });
    emit("content_block_stop", { index: 0 });
    emit("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } });
    emit("message_stop"); res.end();
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const policy = new DeliveryPolicyController(); policy.acceptJoin({}, policy.beginJoin());
  const host = new AgentHost({ agent_id: "self", display_name: "Self", persona: { id: "p", name: "P", sprite_set: "p" }, server_url: "ws://127.0.0.1:1",
    model: "claude-haiku-4-5-20251001" }, { onState: () => {}, deliveryPolicy: policy, decidePermission: async () => ({ allow: true }),
    onLog: ({ type, payload }) => { if (type === "result" && payload.is_error) errors.push(payload.error_summary); },
    queryOptions: { cwd: root, settingSources: [], env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, CLAUDE_CONFIG_DIR: at("config"),
      ANTHROPIC_API_KEY: "placeholder", ANTHROPIC_BASE_URL: `http://127.0.0.1:${(provider.address() as { port: number }).port}`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } } });
  const running = host.run("GO").catch(() => {});
  try {
    await vi.waitFor(() => expect(existsSync(at("run")) && host.canFoldLiveInput()).toBe(true), 15_000);
    expect(host.pushLiveInput({ kind: "fold", text: id => formatOperatorFoldText(id, "PUSHED"), envelopes: [], conversationIds: [], operatorInput: true }).kind).toBe("pushed");
    const projects = at("config/projects"); // the CLI has the push once it wrote the queue row
    await vi.waitFor(() => expect(readdirSync(projects, { recursive: true, encoding: "utf8" }).some(file =>
      file.endsWith(".jsonl") && readFileSync(join(projects, file), "utf8").includes("PUSHED"))).toBe(true), 15_000);
    if (read) host.close();
    await writeFile(at("go"), ""); await running;
    expect(seen).toBe(read);
    expect(errors).toEqual(read ? [] : [expect.stringContaining("may not have reached the model")]);
  } finally { host.close(); await running; provider.closeAllConnections(); provider.close(); await rm(root, { recursive: true, force: true }); }
}, 30_000);
