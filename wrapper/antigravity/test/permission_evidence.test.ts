import "../../../scripts/test/fixtures/test-isolation.mjs";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { describe, expect, it, vi } from "vitest";
import { Generation, type AcpAgyChild } from "../src/generation.js";
import { PermissionEvidence, type Evidence } from "../src/permission_evidence.js";

const RAW = { ServerName: "kaoiro", ToolName: "whoami", Arguments: "{}" };
const OPTIONS = [
  { optionId: "allow", name: "Allow", kind: "allow_once" },
  { optionId: "deny", name: "Deny", kind: "reject_once" },
];

/** A `session/request_permission` line as `agy` 1.5.26 sends it. */
function message(id: unknown, fields: { args?: unknown; rawInput?: unknown; options?: unknown[] | null; callId?: string } = {}) {
  const rawInput = "rawInput" in fields ? fields.rawInput : RAW;
  const args = "args" in fields ? fields.args : rawInput;
  return {
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: {
      sessionId: "s1",
      toolCall: {
        toolCallId: fields.callId ?? "c1",
        name: "call_mcp_tool",
        title: "call_mcp_tool",
        ...(rawInput === undefined ? {} : { rawInput }),
        ...(args === undefined ? {} : { args }),
      },
      ...(fields.options === null ? {} : { options: fields.options ?? OPTIONS }),
    },
  };
}
const line = (id: unknown, fields: Parameters<typeof message>[1] = {}): string => JSON.stringify(message(id, fields));

/** The request the SDK hands over for `message(id, fields)`. */
function request(fields: { sessionId?: string; callId?: string; rawInput?: unknown } = {}): RequestPermissionRequest {
  return {
    sessionId: fields.sessionId ?? "s1",
    toolCall: { toolCallId: fields.callId ?? "c1", rawInput: "rawInput" in fields ? fields.rawInput : RAW },
    options: OPTIONS,
  } as unknown as RequestPermissionRequest;
}

describe("PermissionEvidence", () => {
  it.each([
    ["equal args", RAW, { result: "match" }],
    ["other args", { ...RAW, Arguments: "{\"to\":\"x\"}" }, { result: "mismatch", args: { ...RAW, Arguments: "{\"to\":\"x\"}" } }],
    ["no args", undefined, { result: "absent" }],
  ])("deposits a request with %s and gives it once", (_label, args, expected) => {
    const store = new PermissionEvidence();
    store.see(message(7, { args }));
    expect(store.take(7, request())).toEqual(expected);
    expect(store.take(7, request())).toBeUndefined();
  });

  it("keys by the raw ID: 7 and \"7\" are different requests", () => {
    const store = new PermissionEvidence();
    store.see(message(7));
    expect(store.take("7", request())).toBeUndefined();
    expect(store.take(7, request())).toEqual({ result: "match" });
  });

  it("E3: after a line it could not read, no take finds evidence, a deposit already held included", () => {
    const store = new PermissionEvidence();
    store.see(message(1));
    store.see(undefined);
    store.see(message(2));
    expect(store.take(1, request())).toBeUndefined();
    expect(store.take(2, request())).toBeUndefined();
  });

  it("E4: a second line for a held ID poisons it for good; once taken, the ID's next line deposits its own", () => {
    const store = new PermissionEvidence();
    store.see(message(1, { args: { other: true } }));
    store.see(message(1));
    expect(store.take(1, request())).toBeUndefined();
    store.see(message(1));
    expect(store.take(1, request())).toBeUndefined();
    store.see(message(2, { args: { other: true } }));
    expect(store.take(2, request())).toMatchObject({ result: "mismatch" });
    store.see(message(2));
    expect(store.take(2, request())).toEqual({ result: "match" });
  });

  it("E5: past 64 held deposits and poisoned IDs together, no take finds evidence", () => {
    const within = new PermissionEvidence();
    for (let id = 1; id <= 64; id += 1) within.see(message(id));
    expect(within.take(1, request())).toEqual({ result: "match" });
    const over = new PermissionEvidence();
    for (let id = 1; id <= 65; id += 1) over.see(message(id));
    expect(over.take(1, request())).toBeUndefined();
    // 63 deposits and one poisoned ID are 64; one more deposit is 65.
    const poisoned = new PermissionEvidence();
    for (let id = 1; id <= 64; id += 1) poisoned.see(message(id));
    poisoned.see(message(64));
    poisoned.see(message(65));
    expect(poisoned.take(1, request())).toBeUndefined();
  });

  it("E5: a throw while making evidence leaves no evidence on the connection", () => {
    const store = new PermissionEvidence();
    store.see(message(1));
    const hostile = { ...message(2), get params(): unknown { throw new Error("boom"); } };
    store.see(hostile);
    expect(store.take(1, request())).toBeUndefined();
  });

  it.each([
    ["session", request({ sessionId: "s2" })],
    ["call ID", request({ callId: "c2" })],
    ["rawInput", request({ rawInput: { ...RAW, ToolName: "send_to_agent" } })],
  ])("E6: a request whose %s differs from the line's finds no evidence", (_label, other) => {
    const store = new PermissionEvidence();
    store.see(message(1));
    expect(store.take(1, other)).toBeUndefined();
  });

  it("ignores lines that are no permission request", () => {
    const store = new PermissionEvidence();
    store.see({ jsonrpc: "2.0", method: "session/update", params: {} });
    store.see({ jsonrpc: "2.0", id: 9, result: {} });
    store.see(message(1));
    expect(store.take(1, request())).toEqual({ result: "match" });
  });

  it("holds nothing for a request line without an object toolCall, so its ID's valid line still has evidence", () => {
    const store = new PermissionEvidence();
    store.see({ ...message(3), params: null });
    store.see({ ...message(3), params: { sessionId: "s1", toolCall: "x" } });
    store.see(message(3));
    expect(store.take(3, request())).toEqual({ result: "match" });
  });

  it("holds nothing for an ID that is neither a string nor a number, so such lines spend no budget", () => {
    const store = new PermissionEvidence();
    for (let n = 0; n < 65; n += 1) store.see(message({ n }));
    store.see(message(1));
    expect(store.take(1, request())).toEqual({ result: "match" });
  });
});

/** A child whose stdout the test writes and whose stdin it reads. */
function fakeChild() {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  const written: string[] = [];
  stdin.on("data", (data: Buffer) => written.push(data.toString()));
  const child = Object.assign(new EventEmitter(), {
    stdout, stdin, stderr: new PassThrough(), pid: 1, exitCode: null, signalCode: null, kill: () => true,
  }) as unknown as AcpAgyChild;
  return { child, stdout, written };
}

/** A real generation (tee, SDK, handler); records what each handed-over
 *  request carried and answers it at once. */
function generation() {
  const fake = fakeChild();
  const handed: { requestId: unknown; evidence: Evidence | undefined }[] = [];
  const created = new Generation(1, fake.child, {
    update: () => {},
    permission: async (_request, _signal, requestId, evidence) => {
      handed.push({ requestId, evidence });
      return { outcome: { outcome: "cancelled" } };
    },
    confirmPermission: (_requestId, response) => response,
    write: () => {},
    promptAttempted: () => {},
    error: () => {},
    inbound: () => {},
  });
  return { ...fake, handed, closed: created.connection.closed };
}

describe("evidence through a real generation (stage 2, 2.3)", () => {
  it("hands each request its own line's evidence, keyed by the raw ID", async () => {
    const g = generation();
    g.stdout.write(`${line(7)}\n${line("8", { args: { other: true } })}\n${line(9, { args: undefined })}\n`);
    await vi.waitFor(() => expect(g.handed).toHaveLength(3));
    expect(g.handed).toEqual([
      { requestId: 7, evidence: { result: "match" } },
      { requestId: "8", evidence: { result: "mismatch", args: { other: true } } },
      { requestId: 9, evidence: { result: "absent" } },
    ]);
  });

  it("E1: a line over the tee's limit has no evidence, nor has any later request (E3)", async () => {
    const g = generation();
    const big = { ...RAW, Arguments: "x".repeat(4 * 1024 * 1024) };
    g.stdout.write(`${line(1, { rawInput: big })}\n${line(2)}\n`);
    await vi.waitFor(() => expect(g.handed).toHaveLength(2));
    expect(g.handed.map((entry) => entry.evidence)).toEqual([undefined, undefined]);
  });

  it("E2 and B3: a final line without a newline is never handed over with evidence", async () => {
    const g = generation();
    g.stdout.write(`${line(1)}\n`);
    await vi.waitFor(() => expect(g.handed).toHaveLength(1));
    g.stdout.end(line(2));
    await g.closed;
    // SDK 1.8.0 shuts the connection down before it hands that request over.
    expect(g.handed).toEqual([
      { requestId: 1, evidence: { result: "match" } },
      ...g.handed.slice(1).map(() => ({ requestId: 2, evidence: undefined })),
    ]);
  });

  it("B1: two lines for one ID in one chunk, the first with other args: neither has evidence", async () => {
    const g = generation();
    g.stdout.write(`${line(1, { args: { other: true } })}\n${line(1)}\n`);
    await vi.waitFor(() => expect(g.handed).toHaveLength(2));
    expect(g.handed.map((entry) => entry.evidence)).toEqual([undefined, undefined]);
  });

  it("B2: a line the SDK refuses (no options), then a valid one with its ID: no evidence", async () => {
    const g = generation();
    g.stdout.write(`${line(1, { options: null })}\n`);
    await vi.waitFor(() => expect(g.written.join("")).toContain("\"id\":1"));
    expect(g.handed).toHaveLength(0);
    g.stdout.write(`${line(1)}\n`);
    await vi.waitFor(() => expect(g.handed).toHaveLength(1));
    expect(g.handed[0]!.evidence).toBeUndefined();
  });

  it("B4a and B4b: a mid-stream line with a BOM reaches the handler without evidence, as does every later request", async () => {
    const g = generation();
    g.stdout.write(`${line(1)}\n`);
    await vi.waitFor(() => expect(g.handed).toHaveLength(1));
    g.stdout.write(`\uFEFF${line(2)}\n${line(3)}\n`);
    await vi.waitFor(() => expect(g.handed).toHaveLength(3));
    expect(g.handed).toEqual([
      { requestId: 1, evidence: { result: "match" } },
      { requestId: 2, evidence: undefined },
      { requestId: 3, evidence: undefined },
    ]);
  });
});
