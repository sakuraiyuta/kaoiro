import "../../../scripts/test/fixtures/test-isolation.mjs";
import { expect, it, vi } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runClaudeCli } from "../src/cli.js";
import { AgentHost } from "../src/host.js";

it.each([
  ["send_to_agent", 3500], ["send_to_agent", 25000],
  ["receive_held_input", 3500], ["receive_held_input", 25000],
])("permits a live %s after %i ms approval", async (name, delay) => {
  vi.stubEnv("KAOIRO_CLAUDE_NATIVE_CONTINUATIONS", "1");
  const scratch = await mkdtemp(join(tmpdir(), "kaoiro-delayed-approval-"));
  const transcript = join(scratch, "session.jsonl");
  await writeFile(transcript, "");
  let host: AgentHost;
  let linkOptions: any;
  let permission: any;
  let resolvePermission!: () => void;
  const permissionReady = new Promise<void>(r => { resolvePermission = r; });
  const sent: any[] = [];
  let answer: any;
  let verdict: any;
  let elapsed = 0;
  const now = performance.now.bind(performance);
  const clock = vi.spyOn(performance, "now")
    .mockImplementation(() => now() + elapsed);
  try {
    await runClaudeCli({
      parseCliArgs: () => ({ configPath: "test" }),
      loadConfig: () => ({ agent_id: "self.agent", display_name: "P",
        persona: { id: "p", name: "P", sprite_set: "p" },
        server_url: "ws://localhost:4000/wrapper", initial_prompt: "go" }),
      createServerLink: (_url, _id, options) => {
        linkOptions = options;
        queueMicrotask(() => {
          linkOptions.onReplyBasisMode("v1");
          linkOptions.onPersonaPrompt("system prompt");
        });
        return { deliveryModes: () => undefined,
          send: (envelope: any) => {
            if (envelope.type === "permission_request") {
              permission = envelope.payload;
              resolvePermission();
            }
          },
          sendInterAgent: async (envelope: any) => {
            sent.push(envelope);
            return { kind: "accepted", stamp: null };
          },
          close: () => {}, currentSessionId: () => null,
          setSessionId: () => {}, reportDisconnectIntent: async () => true,
        } as never;
      },
      createHost: (config, options) => {
        host = new AgentHost(config, { ...options, queryFn: ((args: any) => {
          const stream = (async function* () {
            const input = args.prompt[Symbol.asyncIterator]();
            const root = (await input.next()).value;
            const signal = new AbortController().signal;
            const hook = (event: string, fields: any, id?: string) =>
              args.options.hooks[event].at(-1).hooks[0]({
                hook_event_name: event, session_id: "s", prompt_id: "p1",
                transcript_path: transcript, ...fields,
              }, id, { signal });
            await hook("UserPromptSubmit", { prompt: root.message.content });
            yield { type: "system", subtype: "init", session_id: "s" };
            const toolName = `mcp__kaoiro__${name}`;
            const toolInput = name === "send_to_agent"
              ? { to: "peer.agent", kind: "request", body: "hello" } : {};
            await hook("PreToolUse", { tool_name: toolName,
              tool_use_id: "call-1", tool_input: toolInput }, "call-1");
            const allowed = args.options.canUseTool(toolName, toolInput,
              { toolUseID: "call-1", signal });
            await permissionReady;
            expect(host.state).toBe("waiting_permission");
            elapsed = Number(delay);
            linkOptions.onPermissionDecision({
              request_id: permission.request_id, allow: true,
            });
            verdict = await allowed;
            const mcp = args.options.mcpServers.kaoiro;
            let resolveResponse!: (value: any) => void;
            const response = new Promise<any>(r => { resolveResponse = r; });
            const transport: any = { start: async () => {},
              close: async () => {}, send: async (message: any) => {
                resolveResponse(message);
              } };
            await mcp.instance.connect(transport);
            try {
              transport.onmessage({ jsonrpc: "2.0", id: 1,
                method: "tools/call", params: { name, arguments: toolInput,
                  _meta: { "claudecode/toolUseId": "call-1" } } });
              answer = (await response).result;
            } finally { await mcp.instance.close(); }
            yield { type: "result", session_id: "s", result_index: 0,
              subtype: "success", result: "done", is_error: false };
          })();
          return Object.assign(stream, { interrupt: async () => {},
            supportedModels: async () => [] });
        }) as never });
        host.probeRateLimits = async () => {};
        return host;
      },
    });
    const text = answer.content[0].text;
    const body = text.startsWith("{") ? JSON.parse(text) : { text };
    expect(verdict.behavior).toBe("allow");
    expect(body.error).toBeUndefined();
    expect(answer.isError).not.toBe(true);
    if (name === "send_to_agent") expect(sent).toHaveLength(1);
    else expect(body.messages).toEqual([]);
  } finally {
    await host!?.close();
    clock.mockRestore(); vi.unstubAllEnvs();
    await rm(scratch, { recursive: true, force: true });
  }
}, 15000);
