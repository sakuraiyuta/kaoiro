import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

let sid = randomUUID();
let previous;
let empty = false;
const output = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
const reply = (id, result) => output({ id, result });
const config = JSON.parse(readFileSync(
  join(process.env.XDG_CONFIG_HOME, "opencode", "opencode.json"), "utf8",
));
const persona = readFileSync(config.instructions.at(-1), "utf8");
const fault = config.fixtureFault;
const mark = value => appendFileSync(join(config.fixture, "events"), value+"\n");
mark("spawn");
if (process.env.KAOIRO_AGENT !== "1" || process.env.KAOIRO_TEST_SECRET) {
  throw new Error("managed child credentials or marker are wrong");
}

let model = config.model;
let tools;
let prompt;
const modelState = () => ({ configOptions: [{
  id: "model", name: "Model", type: "select", currentValue: model,
  options: [
    { value: "local/first", name: "First" },
    { value: "local/second", name: "Second" },
  ],
}] });

async function mcp(method, params = {}, auth) {
  const headers = Object.fromEntries(
    tools.headers.map(({ name, value }) => [name, value]),
  );
  if (auth) headers.Authorization = auth;
  const response = await fetch(tools.url, {
    method: "POST",
    headers: {
      ...headers,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return await response.json();
}

const send = (meta, auth) => mcp("tools/call", {
  name: "send_to_agent", _meta: meta,
  arguments: { to: "fixture.peer", kind: "inform", body: "actual call" },
}, auth);
const origin = id => ({ "ai.opencode/sessionID": id });

function textUpdate(text) {
  output({
    method: "session/update",
    params: { sessionId: sid, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text },
    } },
  });
}

function finish(id, text) {
  textUpdate(text);
  reply(id, { stopReason: "end_turn" });
}

for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params, result } = JSON.parse(line);
  if (method === "initialize") {
    reply(id, {
      protocolVersion: 1, agentCapabilities: {
        mcpCapabilities: { http: true },
        sessionCapabilities: fault === "capability" ? {} : { fork: {}, delete: {} },
      },
    });
  } else if (method === "session/new") {
    [tools] = params.mcpServers;
    await mcp("initialize", {
      protocolVersion: "2025-11-25", capabilities: {},
      clientInfo: { name: "fixture", version: "1" },
    });
    const listed = await mcp("tools/list");
    const names = listed.result?.tools.map(tool => tool.name).sort();
    if (JSON.stringify(names) !== '["list_agents","send_to_agent","whoami"]') {
      throw new Error("wrong ToolHost inventory");
    }
    reply(id, { sessionId: sid, ...modelState() });
  } else if (method === "session/fork") {
    mark("fork");
    while (existsSync(join(config.fixture, "hold"))) await delay(10);
    if (params.sessionId !== sid) throw new Error("wrong fork source");
    if (empty) {
      output({ id, error: { code: -32602, message: "empty_session" } });
      continue;
    }
    previous = sid;
    if (fault !== "id") sid = randomUUID();
    if (fault === "model") model = "local/wrong";
    reply(id, { sessionId: sid, ...modelState() });
  } else if (method === "session/delete") {
    if (params.sessionId !== previous) throw new Error("wrong delete target");
    mark("delete");
    if (fault === "delete") {
      output({ id, error: { code: -32602, message: "fixture delete refused" } });
    } else reply(id, {});
  } else if (method === "session/set_config_option") {
    if (fault !== "model" || previous === undefined) model = params.value;
    reply(id, modelState());
  } else if (method === "session/prompt") {
    const text = params.prompt[0].text;
    if (params.sessionId !== sid) throw new Error("wrong prompt session");
    mark(text);
    if (text.includes("fixture asks for a reply")) {
      const { result } = await mcp("tools/call", {
        name: "send_to_agent", _meta: origin(sid),
        arguments: {
          to: "fixture.peer", kind: "query", body: "fixture question",
          conversation_id: "fixture-wait", wait_for_response: true,
          timeout_ms: 1500,
        },
      });
      const answer = JSON.parse(result?.content?.[0]?.text ?? "{}");
      finish(id, answer.reply?.payload.body ?? "peer reply missing");
      continue;
    }
    if (text === "partial failure") {
      textUpdate("partial answer");
      output({ id, error: { code: -32603, message: "fixture prompt error" } });
      continue;
    }
    if (text === "invalid tool arguments") {
      const { result } = await mcp("tools/call", {
        name: "send_to_agent", _meta: origin(sid),
        arguments: {
          to: "fixture.peer", kind: "request", body: "invalid send probe",
          wait_for_response: true, timeout_ms: 0,
        },
      });
      output({
        method: "session/update",
        params: { sessionId: sid, update: {
          sessionUpdate: "tool_call_update", toolCallId: "invalid-send",
          status: result?.isError === true ? "failed" : "completed",
        } },
      });
      finish(id, result?.content?.[0]?.text ?? "missing tool result");
      continue;
    }
    if (text === "empty") {
      empty = true;
      output({ id, error: { code: -32602, message: "fixture prompt error" } });
      continue;
    }
    if (text === "cancel") {
      prompt = id;
    } else if (text === "permission" || text === "failed tool then send") {
      prompt = id;
      if (text !== "permission") {
        output({
          method: "session/update",
          params: { sessionId: sid, update: {
            sessionUpdate: "tool_call_update", toolCallId: "failed-execute",
            status: "failed",
          } },
        });
      }
      output({
        id: "permission", method: "session/request_permission",
        params: {
          sessionId: sid, toolCall: { toolCallId: "call", title: "execute" },
          options: [
            { optionId: "once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        },
      });
    } else {
      finish(id, `${model}:${persona}`);
    }
  } else if (method === "session/cancel") {
    mark("cancel-rpc");
    reply(prompt, { stopReason: "cancelled" });
  } else if (id === "permission") {
    if (result.outcome.optionId === "once") {
      for (const meta of [undefined, origin(1), origin(previous ?? "sibling")]) {
        const refused = await send(meta);
        if (!refused.error?.message.includes("stale_tool_call")) {
          throw new Error("unbound send reached the host");
        }
      }
      if (!(await send(origin(sid), "Bearer wrong")).error) {
        throw new Error("unauthenticated send reached the host");
      }
      if (!(await send(origin(sid))).result) throw new Error("valid send failed");
    }
    finish(prompt, "native turn ended");
  }
}
