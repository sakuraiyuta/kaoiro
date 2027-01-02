import "../../../scripts/test/fixtures/test-isolation.mjs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { main, reportStderr } from "../src/bridge.js";
import { ToolHost } from "../src/toolhost.js";

describe("Codex bridge stderr diagnostics", () => {
  it("masks a replaced stderr writer and its local mirror", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kaoiro-codex-bridge-"));
    const mirror = join(directory, "stderr.log");
    const originalPath = process.env.KAOIRO_BRIDGE_STDERR_PATH;
    const originalWrite = process.stderr.write.bind(process.stderr);
    const writes: string[] = [];
    process.env.KAOIRO_BRIDGE_STDERR_PATH = mirror;
    process.stderr.write = ((chunk: string) => {
      writes.push(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      reportStderr("bridge failure: api_key=abcdef123456\n");
    } finally {
      process.stderr.write = originalWrite;
      if (originalPath === undefined) delete process.env.KAOIRO_BRIDGE_STDERR_PATH;
      else process.env.KAOIRO_BRIDGE_STDERR_PATH = originalPath;
    }

    try {
      const mirrored = await readFile(mirror, "utf8");
      expect(writes.join("")).toBe("bridge failure: api_key=********3456\n");
      expect(mirrored).toBe(writes.join(""));
      expect(mirrored).not.toContain("abcdef123456");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

// issue #2292. Both bridges number their calls from 1, so a cancellation names
// an id that the other one uses too.
it("offers the question apart, and ends only the call that Codex gives up on", async () => {
  const calls: Array<{ name: string; end: (text: string) => void; signal: AbortSignal }> = [];
  const host = await ToolHost.listen(["whoami", "ask_user_question"].map(name => ({
    name, description: name, inputSchema: { type: "object" },
    handler: (_input, context) => new Promise(resolve => {
      calls.push({ name, end: text => resolve({ content: [{ type: "text", text }] }), signal: context!.signal! });
    }),
  })));
  vi.stubEnv("KAOIRO_BRIDGE_SOCKET", host.socketPath);
  const open = async (role: string) => {
    vi.stubEnv("KAOIRO_BRIDGE_ASKS", role);
    const [mine, theirs] = InMemoryTransport.createLinkedPair(), codex = new Client({ name: "codex", version: "0" });
    await Promise.all([main(theirs), codex.connect(mine)]);
    return codex;
  };
  const rest = await open("0"), asks = await open("1");
  try {
    for (const [codex, name] of [[rest, "whoami"], [asks, "ask_user_question"]] as const) {
      expect((await codex.listTools()).tools.map(tool => tool.name)).toEqual([name]);
    }
    const given = new AbortController();
    const first = asks.callTool({ name: "ask_user_question" }, undefined, { signal: given.signal }).catch(() => "given up");
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const second = asks.callTool({ name: "ask_user_question" }), other = rest.callTool({ name: "whoami" });
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    given.abort();
    await expect(first).resolves.toBe("given up");
    await vi.waitFor(() => expect(calls.filter(call => call.signal.aborted)).toEqual([calls[0]]));
    calls.find(call => call !== calls[0] && call.name === "ask_user_question")!.end("A");
    await expect(second).resolves.toMatchObject({ content: [{ text: "A" }] });
    await asks.close();
    calls.find(call => call.name === "whoami")!.end("B");
    await expect(other).resolves.toMatchObject({ content: [{ text: "B" }] });
  } finally { await rest.close(); await asks.close(); host.close(); vi.unstubAllEnvs(); }
});
