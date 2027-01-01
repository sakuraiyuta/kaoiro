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
let cancellingChild = false;
let childHandoff;
const capability = "opencode/child-session-updates";
const method = "opencode/session/child_update";
const child = (childSessionId, data, rootSessionId = sid, fields = {}) => ({
  method,
  params: {
    rootSessionId, parentSessionId: rootSessionId, childSessionId,
    depth: 1, title: "private child title", ...fields, ...data,
  },
});
const status = (id, status, root, fields) =>
  child(id, { type: "status", status }, root, fields);
function projection(id, payload, nested = {}, outer = {}) {
  const { parentID = sid, depth = 1, ...metadata } = nested;
  return child(id, { type: "update", update: {
    ...payload, _meta: { "opencode/child-session": {
      id, parentID, depth, ...metadata,
    } },
  } }, sid, { parentSessionId: parentID, depth, ...outer });
}
const textChunk = text => ({
  sessionUpdate: "agent_message_chunk", content: { type: "text", text },
});
const toolUpdate = status => ({
  sessionUpdate: "tool_call_update", toolCallId: "child:tool", status,
});
function batch(...frames) {
  process.stdout.write(frames.map(frame =>
    JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n").join(""));
}
async function releaseChild() {
  const marker = join(config.fixture, "release-child");
  while (!existsSync(marker)) await delay(10);
}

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

function writeOptIn(value) {
  appendFileSync(join(config.fixture, "startup"), JSON.stringify(value) + "\n");
}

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
    writeOptIn(params.clientCapabilities?._meta?.[capability]);
    reply(id, {
      protocolVersion: 1, agentCapabilities: {
        ...(fault === "child-missing" ? {} : {
          _meta: { [capability]: fault === "child-false" ? false :
            fault === "child-malformed" ? "true" : true },
        }),
        mcpCapabilities: { http: true },
        sessionCapabilities: fault === "capability" ? {} : { fork: {}, delete: {} },
      },
    });
  } else if (method === "session/new") {
    appendFileSync(join(config.fixture, "startup"), "new\n");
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
    if (childHandoff) {
      batch(status("stale", "created"), status("before", "completed"));
    }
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
    if (text === "child handoff") {
      childHandoff = true;
      batch(...["before", "after", "missing", "collision"].map(id =>
        status(id, "created")));
      finish(id, "first");
      continue;
    }
    if (text === "next child root") {
      batch(status("stale", "created", previous),
        status("before", "completed", previous),
        status("after", "completed"),
        status("after", "completed", previous),
        status("collision", "created"),
        status("new", "created"), status("new", "failed", previous),
        status("new", "completed"));
      finish(id, "next");
      continue;
    }
    if (text === "child lifecycle" || text === "child cancel") {
      batch(status("early", "completed"),
        status("unrelated-root", "created", "wrong"),
        status("wrong-parent", "created", sid, { parentSessionId: "wrong" }),
        status("bad-depth", "created", sid, { depth: 2 }),
        status("grandchild", "created", sid, { depth: 2, parentSessionId: "sub" }),
        status(sid, "created"), status("", "created"),
        status("tasklist", "created"), status("early", "running"),
        child("ignored", { type: "update", status: "created" }),
        status("early", "created"), status("early", "created"),
        status("late", "created"), status("early", "completed"),
        status("early", "completed"), status("early", "created"),
        status("late", "stopped"), status("late", true),
        status("late", "future"), status("late", "completed", "wrong"),
        status("late", "completed", sid, { parentSessionId: "wrong" }),
        status("late", "completed", sid, { depth: 2 }));
      if (text === "child cancel") {
        cancellingChild = true;
        prompt = id;
      } else {
        finish(id, "parent end");
        await releaseChild();
        output(status("late", "completed"));
      }
      continue;
    }
    if (text === "child wake") {
      finish(id, "parent end");
      await releaseChild();
      batch(status("wake", "created"), status("wake", "completed"));
      continue;
    }
    if (text === "child retry") {
      batch(status("retry", "created"), status("retry", "failed"),
        status("retry", "interrupted"), status("failure", "created"),
        status("failure", "failed"));
      finish(id, "parent survives");
      continue;
    }
    if (text === "child limits") {
      batch(status("a".repeat(257), "created"),
        status("é".repeat(129), "created"),
        status("é".repeat(128), "created"),
        ...Array.from({ length: 63 }, (_, i) => status("b" + i, "created")),
        status("full", "created"), status("b0", "completed"),
        status("spent", "created"));
      finish(id, "full");
      continue;
    }
    if (text === "child next limits") {
      batch(status("new-root", "created"), status("also-full", "created"),
        status("b1", "completed", previous),
        status("now-fits", "created"));
      finish(id, "next");
      continue;
    }
    if (text.startsWith("child projection ")) {
      const mode = text.split(" ").at(-1);
      const update = (frame) => mode === "standard" ? {
        method: "session/update",
        params: { sessionId: sid, update: frame.params.update },
      } : frame;
      const failure = mode === "error"
        ? { error: { code: -32603, message: "fixture error" } }
        : { result: { stopReason: "end_turn" } };
      batch(
        ...(mode === "standard" ? [] : [{ id: "unrelated", result: {} }]),
        update(projection("kid", textChunk("child;"))),
        update(projection("grand", textChunk("grandchild;"),
          { parentID: "kid", depth: 2 })),
        update(projection("kid", { ...toolUpdate("in_progress"),
          sessionUpdate: "tool_call", title: "child tool" })),
        update(projection("kid", toolUpdate(mode === "failed" ? "failed" : "completed"))),
        ...(mode === "standard" ? [] : [
          projection("kid", textChunk("bad child"), { id: "different" }),
          projection("kid", textChunk("bad parent"),
            { parentID: "different", depth: 2 }, { parentSessionId: "ancestor" }),
          projection("kid", textChunk("bad depth"),
            { parentID: "ancestor", depth: 3 }, { depth: 2 }),
          projection("kid", textChunk("stale root"), { parentID: "other" }, {
            rootSessionId: "other",
          }),
          { ...projection("kid", textChunk("invalid notification")), id: "fake" },
          { ...projection("kid", textChunk("invalid protocol")), jsonrpc: "1.0" },
          child("kid", { type: "update", update: textChunk("missing context") }),
        ]),
        { method: "session/update", params: { sessionId: sid,
          update: textChunk("parent") } },
        { id, ...failure },
        ...(mode === "standard" ? [] : [
          projection("kid", textChunk("late child")),
          projection("kid", toolUpdate("failed")),
          status("kid", "failed"),
        ]),
      );
      continue;
    }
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
    if (text === "failed tool then max tokens") {
      output({
        method: "session/update",
        params: { sessionId: sid, update: {
          sessionUpdate: "tool_call_update", toolCallId: "failed-execute",
          status: "failed",
        } },
      });
      reply(id, { stopReason: "max_tokens" });
      continue;
    }
    if (text === "empty") {
      empty = true;
      output({ id, error: { code: -32602, message: "fixture prompt error" } });
      continue;
    }
    if (text === "cancel" || text.includes("fixture peer cancellation")) {
      prompt = id;
    } else if (text.startsWith("permission") || text === "failed tool then send") {
      prompt = id;
      if (text === "permission standard") {
        const update = projection("kid", textChunk("child before permission"));
        output({ method: "session/update",
          params: { sessionId: sid, update: update.params.update } });
      } else if (text === "permission extension") {
        output(projection("kid", textChunk("child before permission")));
      } else if (text === "failed tool then send") {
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
    if (cancellingChild) {
      await releaseChild();
      output(status("late", "completed"));
    }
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
