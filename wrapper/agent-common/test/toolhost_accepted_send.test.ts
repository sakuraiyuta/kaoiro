import "../../../scripts/test/fixtures/test-isolation.mjs";
import http from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { InterAgentTool } from "../src/inter_agent.js";
import { ToolHost } from "../src/toolhost.js";
import type { WrapperConfig } from "../src/types.js";

const CONFIG: WrapperConfig = {
  agent_id: "self.agent",
  persona: { id: "mio", name: "澪", sprite_set: "mio" },
  display_name: "澪",
  server_url: "ws://localhost:4000/wrapper",
};

const hosts: ToolHost[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.close();
});

/** One `send_to_agent` call on the real HTTP path. */
function callSend(host: ToolHost): Promise<string> {
  const entry = host.mcpServer();
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: {
      name: "send_to_agent",
      arguments: { to: "peer.agent", kind: "inform", body: "hello" },
    },
  });
  return new Promise((resolve, reject) => {
    const request = http.request(entry.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: entry.headers[0]!.value,
        "Content-Length": Buffer.byteLength(body),
        Connection: "close",
      },
    }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (d) => (text += d));
      response.on("end", () => resolve(text));
    });
    request.on("error", reject);
    request.end(body);
  });
}

it("answers a send the server accepted before its turn ended", async () => {
  type Accepted = { kind: "accepted"; stamp: null };
  let accept!: (value: Accepted) => void;
  const sink = vi.fn(() => new Promise<Accepted>((done) => { accept = done; }));
  const tool = new InterAgentTool({
    config: CONFIG,
    getState: () => "tool_running",
    requireLiveToolSignal: true,
    newId: () => "test-conversation",
    send: vi.fn(),
    sendInterAgent: sink,
  });
  const turn = new AbortController();
  const host = await ToolHost.listen(tool.descriptors(), {
    turnSignal: () => turn.signal,
  });
  hosts.push(host);

  const answer = callSend(host);
  await vi.waitFor(() => expect(sink).toHaveBeenCalledOnce());
  turn.abort();
  accept({ kind: "accepted", stamp: null });

  const text = await answer;
  expect(text).not.toContain("stale_tool_call");
  expect(text).toContain("test-conversation");
});
