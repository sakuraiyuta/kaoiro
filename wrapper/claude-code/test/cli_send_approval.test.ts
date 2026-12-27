import "../../../scripts/test/fixtures/test-isolation.mjs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { INTER_AGENT_TOOL_FQN as name } from "@kaoiro/agent-common";
import { AgentHost } from "../src/host.js";
import { runClaudeCli } from "../src/cli.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

// Exercise the CLI's host, broker, hooks and in-process SDK MCP transport.
// Only the query stream and the server link are stand-ins.
it.each([
  "status before success", "round trip", "failed first request",
  "SDK plan then default", "cached allow", "direct SDK allow",
  "missing stamp",
])("asks again after %s", async scenario => {
  const scratch = await mkdtemp(join(tmpdir(), "kaoiro-approval-"));
  const transcript = join(scratch, "session.jsonl");
  await writeFile(transcript, "");
  let host!: AgentHost;
  let link: any;
  let prompts = 0;
  let completed = false;
  const apply = vi.fn(async () => {});
  const listeners = process.listeners("SIGINT");
  try {
    await runClaudeCli({
      parseCliArgs: () => ({ configPath: "test" }),
      loadConfig: () => ({ agent_id: "self.agent", display_name: "P",
        persona: { id: "p", name: "P", sprite_set: "p" },
        server_url: "ws://localhost:4000/wrapper", initial_prompt: "go" }),
      createServerLink: (_url, _id, options) => {
        link = options;
        queueMicrotask(() => {
          link.onReplyBasisMode("v1");
          link.onPersonaPrompt("system prompt");
        });
        return { deliveryModes: () => undefined,
          send: (envelope: any) => {
            if (envelope.type !== "permission_request") return;
            prompts++;
            queueMicrotask(() => link.onPermissionDecision({
              request_id: envelope.payload.request_id, allow: true,
            }));
          },
          sendInterAgent: async () => ({ kind: "accepted", stamp: null }),
          close: () => {}, currentSessionId: () => null,
          setSessionId: () => {}, reportDisconnectIntent: async () => true,
        } as never;
      },
      createHost: (config, options) => {
        host = new AgentHost(config, { ...options, queryFn: ((args: any) => {
          const stream = (async function* () {
            const sdk = args.options;
            const root = (await args.prompt[Symbol.asyncIterator]().next()).value;
            const signal = new AbortController().signal;
            const hook = (event: string, fields: any, id?: string) =>
              sdk.hooks[event].at(-1).hooks[0]({
                hook_event_name: event, session_id: "s", prompt_id: "p",
                transcript_path: transcript, ...fields,
              }, id, { signal });
            await hook("UserPromptSubmit", { prompt: root.message.content });
            yield { type: "system", subtype: "init", session_id: "s" };
            const mcp = sdk.mcpServers.kaoiro.instance;
            let reply!: (message: any) => void;
            const transport: any = { start: async () => {},
              close: async () => {}, send: async (msg: any) => reply(msg) };
            await mcp.connect(transport);
            let count = 0;
            const prepare = async (cid: string, ask?: boolean) => {
              const id = "send-" + ++count;
              const input = { to: "peer." + cid, kind: "inform",
                body: "hello", conversation_id: cid };
              const fields = { tool_name: name, tool_use_id: id, tool_input: input };
              await hook("PreToolUse", fields, id);
              if (ask !== undefined) {
                const before = prompts;
                const result = await sdk.canUseTool(name, input,
                  { toolUseID: id, signal });
                expect(result.behavior).toBe("allow");
                expect(prompts - before).toBe(ask ? 1 : 0);
              }
              return async () => {
                const response = new Promise<any>(done => { reply = done; });
                transport.onmessage({ jsonrpc: "2.0", id: count,
                  method: "tools/call", params: { name: "send_to_agent",
                    arguments: input, _meta: { "claudecode/toolUseId": id } } });
                const result = (await response).result;
                expect(result.content[0].text).toContain("sent to peer.");
                expect(host.takeSendApprovalEpoch(id)).toBeUndefined();
              };
            };
            try {
              if (scenario === "missing stamp") {
                for (const event of ["PostToolUse", "PostToolUseFailure", "PermissionDenied"]) {
                  const fields = { tool_name: name, tool_use_id: event,
                    tool_input: {}, prompt_id: undefined };
                  const pre = hook("PreToolUse", fields, event);
                  expect(host.takeSendApprovalEpoch(event)).toBe(host.sendApprovalEpoch);
                  await pre;
                  await hook("PreToolUse", fields, event);
                  await hook(event, fields, event);
                  expect(host.takeSendApprovalEpoch(event)).toBeUndefined();
                }
                for (let n = 0; n <= 8192; ++n) {
                  const id = "unused-" + n;
                  await hook("PreToolUse", { tool_name: name, tool_use_id: id,
                    tool_input: {}, prompt_id: undefined }, id);
                }
                expect(host.takeSendApprovalEpoch("unused-0")).toBeUndefined();
                expect(host.takeSendApprovalEpoch("unused-1")).toBeTypeOf("symbol");
                const send = await prepare("one");
                expect(host.takeSendApprovalEpoch("send-1")).toBeTypeOf("symbol");
                await send();
              } else {
                await (await prepare("one", true))();
                await (await prepare("two"))();
                await host.setPermissionMode("default");
                await prepare("one", false);
                const first = deferred();
                const next = deferred();
                if (scenario === "status before success") {
                  apply.mockReturnValueOnce(first.promise);
                  const pending = host.setPermissionMode("plan");
                  yield { type: "system", subtype: "status", session_id: "s",
                    permissionMode: "plan" };
                  await prepare("one", false);
                  first.resolve();
                  await pending;
                } else if (scenario === "round trip") {
                  apply.mockReturnValueOnce(first.promise)
                    .mockReturnValueOnce(next.promise);
                  const out = host.setPermissionMode("plan");
                  const back = host.setPermissionMode("default");
                  first.resolve();
                  await out;
                  await (await prepare("one", true))();
                  next.resolve();
                  await back;
                } else if (scenario === "failed first request") {
                  apply.mockImplementationOnce(async () => {
                    await first.promise;
                    throw new Error("failed");
                  }).mockReturnValueOnce(next.promise);
                  const failed = host.setPermissionMode("plan");
                  const retry = host.setPermissionMode("plan");
                  first.resolve();
                  await expect(failed).rejects.toThrow("failed");
                  await prepare("one", false);
                  next.resolve();
                  await retry;
                } else if (scenario === "SDK plan then default") {
                  yield { type: "system", subtype: "status", session_id: "s",
                    permissionMode: "plan" };
                  await prepare("one", false);
                  await host.setPermissionMode("default");
                } else {
                  const send = await prepare("one",
                    scenario === "cached allow" ? false : undefined);
                  await host.setPermissionMode("plan");
                  await send();
                }
                await prepare("two", true);
              }
              await (await prepare("one", true))();
              await prepare("one", false);
              completed = true;
            } finally { await mcp.close(); }
            yield { type: "result", session_id: "s", result_index: 0,
              subtype: "success", result: "done", is_error: false };
          })();
          return Object.assign(stream, { interrupt: async () => {},
            supportedModels: async () => [], setPermissionMode: apply });
        }) as never });
        host.probeRateLimits = async () => {};
        return host;
      },
    });
    expect(completed).toBe(true);
  } finally {
    await host?.close();
    await rm(scratch, { recursive: true, force: true });
    for (const listener of process.listeners("SIGINT")) {
      if (!listeners.includes(listener)) process.off("SIGINT", listener);
    }
  }
});
