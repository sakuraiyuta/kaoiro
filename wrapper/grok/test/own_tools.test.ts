import "../../../scripts/test/fixtures/test-isolation.mjs";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolDescriptor, WrapperConfig } from "@kaoiro/agent-common";
import { AcpSession } from "../src/acp/session.js";
import * as acpConnection from "../src/acp/connection.js";
import { GrokHost, type GrokHostOptions } from "../src/host.js";
import { ownToolAllowOnce } from "../src/grok/own_tools.js";

const executable = fileURLToPath(new URL("./fixtures/grok.mjs", import.meta.url));
const config: WrapperConfig = { agent_id: "own-tools", display_name: "Own tools", server_url: "ws://127.0.0.1:1/agent",
  persona: { id: "default", name: "Default", sprite_set: "default" }, sandbox: "danger-full-access", network_access: true };
const MEASURED = { line: "grok 2.0.21 (87734434fd21, public 1.0.112) [unified]", running: "2.0.21" };
const SID = "fixture-session";
// The request that Grok 2.0.21 sends, "allow always" first.
const OPTIONS = [
  { optionId: "allow-edits-session", name: "Always", kind: "allow_always" },
  { optionId: "allow-once", name: "Allow", kind: "allow_once" },
  { optionId: "reject-once", name: "Reject", kind: "reject_once" },
];
const input = { to: "peer-1", kind: "inform", body: "hello" };
const raw = { variant: "MCPTool", tool_name: "kaoiro__send_to_agent", tool_input: input as unknown };
const from = (id: unknown) => ({ "x.ai/requestingSessionId": id });
interface Ask {
  announce?: boolean; late?: boolean; sessionId?: string;
  toolCall?: Record<string, unknown>; options?: typeof OPTIONS;
}

const hosts: GrokHost[] = [];
const scratch: string[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) { host.close(); await host.closed; }
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function started(build: { line: string | null; running?: string } = MEASURED,
  extra: Partial<GrokHostOptions> = {}) {
  const root = mkdtempSync(join(homedir(), ".kaoiro-grok-1793-"));
  scratch.push(root);
  const events = join(root, "events.jsonl");
  const buildFile = join(root, "build.json");
  const setBuild = (value: typeof build) => writeFileSync(buildFile, JSON.stringify(value));
  setBuild(build);
  const asked: string[] = [];
  const calls: unknown[] = [];
  const tool = (name: string): ToolDescriptor => ({ name, description: name, inputSchema: { type: "object" },
    handler: async (args) => { calls.push([name, args]); return { content: [{ type: "text", text: "ok" }] }; } });
  const host = new GrokHost({
    config, cwd: root, personaPrompt: "fixture", executable, permissionSyncSupported: true,
    env: { ...process.env, KAOIRO_TEST_GROK_EVENTS: events, KAOIRO_TEST_GROK_BUILD_FILE: buildFile },
    send: () => {}, toolDescriptors: [tool("whoami"), tool("send_to_agent")],
    decidePermission: async (title) => { asked.push(title); return { allow: false }; },
    ...extra,
  });
  hosts.push(host);
  void host.run().catch(() => {});
  await vi.waitFor(() => expect(host.state).toBe("waiting_input"), { timeout: 10_000 });
  const answers = () => readFileSync(events, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    .filter((row) => row.event === "own-ask-response").map((row) => row.answer);
  const ask = async (change: Ask = {}, name = "send_to_agent", args: unknown = input) => {
    const before = answers().length;
    await host.send("ask:" + JSON.stringify({ options: OPTIONS, call: { name, arguments: args }, ...change,
      toolCall: { title: "TITLE", rawInput: raw, _meta: from(SID), ...change.toolCall } }));
    await vi.waitFor(() => expect(answers()).toHaveLength(before + 1), { timeout: 5_000 });
    return answers().at(-1);
  };
  return { host, ask, asked, calls, setBuild };
}
const ALLOWED = { outcome: "selected", optionId: "allow-once" };
const REJECTED = { outcome: "selected", optionId: "reject-once" };

describe("Grok's request for a kaoiro tool (issue #1793)", () => {
  it("allows a registered tool once, without asking the operator", async () => {
    const { ask, asked, calls } = await started();
    expect(await ask()).toEqual(ALLOWED);
    expect(await ask({ toolCall: { rawInput: { ...raw, tool_name: "kaoiro__whoami", tool_input: {} } } }, "whoami", {}))
      .toEqual(ALLOWED);
    expect(asked).toEqual([]);
    expect(calls).toEqual([["send_to_agent", input], ["whoami", {}]]);
  });

  const rawInput = (change: Record<string, unknown>) => ({ toolCall: { rawInput: { ...raw, ...change } } });
  const { variant: _variant, ...withoutVariant } = raw;
  it.each<[string, Ask]>([
    ["another server", rawInput({ tool_name: "other__send_to_agent" })],
    ["another case of the server name", rawInput({ tool_name: "Kaoiro__send_to_agent" })],
    ["a sign added to the server name", rawInput({ tool_name: "kaoiro.__send_to_agent" })],
    ["another case of the tool name", rawInput({ tool_name: "kaoiro__Send_to_agent" })],
    ["a tool kaoiro does not register", rawInput({ tool_name: "kaoiro__decoy_only" })],
    ["the tool that Grok adds to a server", rawInput({ tool_name: "kaoiro__mcp_auth" })],
    ["a tool name that is not text", rawInput({ tool_name: ["kaoiro__send_to_agent"] })],
    ["another variant", rawInput({ variant: "mcptool" })],
    ["an extra key", rawInput({ server: "kaoiro" })],
    ["a missing key", { toolCall: { rawInput: withoutVariant } }],
    ["an unknown key in place of a known one", { toolCall: { rawInput: { ...withoutVariant, kind: "MCPTool" } } }],
    ["arguments that are a list", rawInput({ tool_input: [] })],
    ["arguments that are null", rawInput({ tool_input: null })],
    ["no raw input", { toolCall: { rawInput: undefined } }],
    ["a subagent's session", { toolCall: { _meta: from("child-session") } }],
    ["no requesting session", { toolCall: { _meta: {} } }],
    ["no one-time option", { options: OPTIONS.filter((option) => option.kind !== "allow_once") }],
  ])("leaves the decision to the operator for %s", async (_name, change) => {
    const { ask, asked, calls } = await started();
    expect(await ask(change)).toEqual(REJECTED);
    expect(asked).toEqual(["TITLE"]);
    expect(calls).toEqual([]);
  });

  it.each<[string, { line: string | null; running?: string }]>([
    ["another version", { line: "grok 2.0.22 (87734434fd21, public 1.0.112) [unified]", running: "2.0.21" }],
    ["text after the version line", { ...MEASURED, line: `${MEASURED.line} dirty` }],
    ["another commit", { ...MEASURED, line: MEASURED.line.replace("87734434fd21", "87734434fd22") }],
    ["no version line", { ...MEASURED, line: null }],
    ["another version in the running process", { ...MEASURED, running: "2.0.22" }],
    ["no version in the running process", { line: MEASURED.line }],
  ])("leaves the decision to the operator with %s", async (_name, build) => {
    const { ask, asked } = await started(build);
    expect(await ask()).toEqual(REJECTED);
    expect(asked).toEqual(["TITLE"]);
  });

  it.each<[string, Ask]>([
    ["another ACP session", { sessionId: "other-session" }],
    ["a call the turn did not make", { announce: false }],
    ["a call after the turn ended", { late: true }],
  ])("cancels a request for %s", async (_name, change) => {
    const { ask, asked, calls } = await started();
    expect(await ask(change)).toEqual({ outcome: "cancelled" });
    expect(asked).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("leaves the decision to the operator once the turn is interrupted", async () => {
    // Interrupt once the prompt is out. The cancel is held back, so the request
    // arrives after the interrupt and before the turn ends.
    const turn = { interrupt: () => {} };
    const { host, ask, asked, calls } = await started(MEASURED,
      { onTurnStart: () => queueMicrotask(() => turn.interrupt()) });
    turn.interrupt = () => { void host.interrupt(); };
    const cancel = vi.spyOn(AcpSession.prototype, "cancel")
      .mockResolvedValue(undefined);
    try {
      expect(await ask()).toEqual(REJECTED);
      expect(cancel).toHaveBeenCalledOnce();
    } finally { cancel.mockRestore(); }
    expect(asked).toEqual(["TITLE"]);
    expect(calls).toEqual([]);
  });

  it("leaves a request that is already withdrawn to the existing handling", async () => {
    const connect = acpConnection.connectAcp;
    const spy = vi.spyOn(acpConnection, "connectAcp").mockImplementation(((child, handlers, extension) =>
      connect(child, { ...handlers, permission: (request) => handlers.permission(request, AbortSignal.abort()) },
        extension)) as typeof connect);
    try {
      const { ask, asked, calls } = await started();
      expect(await ask()).toEqual(REJECTED);
      expect(asked).toEqual(["TITLE"]);
      expect(calls).toEqual([]);
    } finally { spy.mockRestore(); }
  });

  it("applies to a resumed session, and checks the build again for each launch", async () => {
    const { host, ask, asked, setBuild } = await started(MEASURED, { resumeSessionId: SID });
    expect(await ask()).toEqual(ALLOWED);
    const select = (revision: number, sandbox: "danger-full-access" | "workspace-write") =>
      host.setPermission({ revision, requested: { sandbox, network_access: true } });
    // Each sandbox change starts another Grok process with session/load.
    setBuild({ ...MEASURED, running: "2.0.22" });
    const pid = host.processId;
    await select(1, "workspace-write");
    expect(await ask()).toEqual(REJECTED);
    expect(host.processId).not.toBe(pid);
    expect(asked).toEqual(["TITLE"]);
    setBuild(MEASURED);
    await select(2, "danger-full-access");
    expect(await ask()).toEqual(ALLOWED);
    expect(asked).toEqual(["TITLE"]);
  });

  it("never takes two missing or empty session ids for a match", () => {
    const names = new Set(["kaoiro__send_to_agent"]);
    const request = (_meta: Record<string, unknown>) => ({ sessionId: SID, options: OPTIONS,
      toolCall: { toolCallId: "t", rawInput: raw, _meta } }) as Parameters<typeof ownToolAllowOnce>[0];
    expect(ownToolAllowOnce(request(from(SID)), SID, names)).toBe("allow-once");
    expect(ownToolAllowOnce(request({}), undefined, names)).toBeUndefined();
    expect(ownToolAllowOnce(request(from("")), "", names)).toBeUndefined();
  });
});
