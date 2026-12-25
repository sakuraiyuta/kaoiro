import "../../../scripts/test/fixtures/test-isolation.mjs";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { askGate } from "../src/hook_client.js";
import { HookGateServer, type HookGateHandlers } from "../src/hook_gate.js";
import { STOP_CONTINUE_REASON } from "../src/stop_answer.js";

const SESSION = "session-g";
const open: HookGateServer[] = [];

afterEach(() => {
  for (const server of open.splice(0)) server.close();
});

async function start(stop?: HookGateHandlers["stop"]) {
  const seen: unknown[] = [];
  const server = await HookGateServer.listen({
    nonce: "nonce",
    handlers: {
      stop: stop ?? ((request) => {
        seen.push(request);
        return { decision: "stop" };
      }),
    },
  });
  open.push(server);
  return { server, seen };
}

function stopBody(extra: Record<string, unknown> = {}) {
  return { hookEventName: "Stop", conversationId: SESSION, terminationReason: "NO_TOOL_CALL", fullyIdle: false, executionNum: 2, ...extra };
}

function rawLine(path: string, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => { buffer += chunk; });
    socket.on("end", () => resolve(buffer));
    socket.on("error", reject);
    socket.on("connect", () => socket.write(`${line}\n`));
  });
}

describe("HookGateServer: Stop", () => {
  it("answers continue with the reason, and stop", async () => {
    const answers = [{ decision: "continue" as const, reason: STOP_CONTINUE_REASON }, { decision: "stop" as const }];
    const requests: unknown[] = [];
    const { server } = await start((request) => {
      requests.push(request);
      return answers.shift()!;
    });
    await expect(askGate(server.socketPath, server.nonce, stopBody(), 1_000)).resolves.toEqual({ decision: "continue", reason: STOP_CONTINUE_REASON });
    await expect(askGate(server.socketPath, server.nonce, stopBody({ error: "boom" }), 1_000)).resolves.toEqual({ decision: "stop" });
    expect(requests).toEqual([
      { conversationId: SESSION, terminationReason: "NO_TOOL_CALL", fullyIdle: false },
      { conversationId: SESSION, terminationReason: "NO_TOOL_CALL", fullyIdle: false, error: "boom" },
    ]);
  });
});

describe("HookGateServer: invalid requests", () => {
  it.each([
    ["a wrong nonce", { ...stopBody(), nonce: "other" }],
    ["no nonce", stopBody()],
    ["no conversation ID", { ...stopBody(), conversationId: undefined, nonce: "nonce" }],
    ["a PreToolUse request", { hookEventName: "PreToolUse", conversationId: SESSION, toolCall: { id: "c1", name: "run_command", args: {} }, nonce: "nonce" }],
    ["another event", { ...stopBody(), hookEventName: "PostToolUse", nonce: "nonce" }],
  ])("denies %s without asking the handler", async (_label, body) => {
    const { server, seen } = await start();
    const answer = await rawLine(server.socketPath, JSON.stringify(body));
    expect(JSON.parse(answer)).toEqual({ decision: "deny", reason: "kaoiro: invalid gate request" });
    expect(seen).toEqual([]);
  });

  it.each([["not JSON", "not-json"], ["null", "null"], ["an array", "[]"]])("denies a line that is %s", async (_label, line) => {
    const { server, seen } = await start();
    expect(JSON.parse(await rawLine(server.socketPath, line))).toEqual({ decision: "deny", reason: "kaoiro: invalid gate request" });
    expect(seen).toEqual([]);
  });
});

describe("HookGateServer: framing", () => {
  it("answers one line per connection and ignores a second line", async () => {
    const { server, seen } = await start();
    const line = JSON.stringify({ ...stopBody(), nonce: "nonce" });
    const answer = await rawLine(server.socketPath, `${line}\n${line}`);
    expect(answer.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(answer)).toEqual({ decision: "stop" });
    expect(seen).toHaveLength(1);
  });

  it("waits for the newline of a request split across writes", async () => {
    const { server, seen } = await start();
    const line = JSON.stringify({ ...stopBody(), nonce: "nonce" });
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = createConnection(server.socketPath);
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => { buffer += chunk; });
      socket.on("end", () => resolve(buffer));
      socket.on("error", reject);
      socket.on("connect", () => {
        socket.write(line.slice(0, 20));
        setTimeout(() => socket.write(`${line.slice(20)}\n`), 20);
      });
    });
    expect(JSON.parse(answer)).toEqual({ decision: "stop" });
    expect(seen).toHaveLength(1);
  });
});

describe("HookGateServer: close", () => {
  it("closes a connection still waiting for its line and removes its directory", async () => {
    const { server, seen } = await start();
    const closed = new Promise<string>((resolve) => {
      const socket = createConnection(server.socketPath);
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => { buffer += chunk; });
      // A reset reads as an error rather than an end; both mean closed.
      socket.on("close", () => resolve(buffer));
      socket.on("error", () => resolve(buffer));
      socket.on("connect", () => {
        socket.write("{\"hookEventName\":");
        setTimeout(() => server.close(), 20);
      });
    });
    await expect(closed).resolves.toBe("");
    expect(seen).toEqual([]);
    expect(existsSync(server.socketPath)).toBe(false);
  });
});
