import "../../../scripts/test/fixtures/test-isolation.mjs";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as acp from "@agentclientprotocol/sdk";
import { fitsApprovalPayload, type WrapperConfig } from "@kaoiro/agent-common";
import { MuseHost, type MuseHostOptions } from "../src/host.js";
import { CallRecords, permissionDisplay } from "../src/permission_display.js";

// Real frames: fixtures/muse-real-permission-frames.jsonl holds, byte for
// byte, six `json` payloads of the Muse 1.5.0-R11039.1 ACP recording at
// lines 22-23 (bash), 58-59 (web_fetch) and 268-269 (MCP send_to_agent),
// 1-based, of muse-acp.jsonl (sha256 34b21c9a62058474ba9d53cc2a1e2050
// 331bbb1d4e7a16c4972d7fd64bcb6964, a measurement of the standalone
// trial route). Each pair is a tool_call and the request that follows it.
// The recording was scanned for host names, home paths and credentials:
// none. Its web_fetch target is a name under the reserved `.test` domain,
// kept as recorded. The fake only swaps the session id and the request ids.
// Frames written by hand in the unit tests below are synthetic.

const executable = fileURLToPath(new URL("./fixtures/muse.mjs", import.meta.url));
const real = readFileSync(
  new URL("./fixtures/muse-real-permission-frames.jsonl", import.meta.url), "utf8",
).trim().split("\n").map((line) => JSON.parse(line));
const [bashCall, bashAsk, webCall, webAsk, mcpCall, mcpAsk] = real;

const config: WrapperConfig = {
  agent_id: "muse-test",
  persona: { id: "default", name: "Default", sprite_set: "default" },
  display_name: "Muse test",
  server_url: "ws://127.0.0.1:1/agent",
};

type Update = acp.SessionNotification["update"];
const call = (id: string, fields: Record<string, unknown> = {}) => ({
  sessionUpdate: "tool_call", toolCallId: id, title: "t", rawInput: { a: 1 },
  status: "pending", ...fields,
}) as unknown as Update;
const change = (id: string, fields: Record<string, unknown>) =>
  ({ sessionUpdate: "tool_call_update", toolCallId: id, ...fields }) as unknown as Update;
const ask = (id: string, fields: Record<string, unknown> = {}) =>
  ({ toolCallId: id, ...fields }) as acp.RequestPermissionRequest["toolCall"];
const records = (...updates: Update[]) => {
  const r = new CallRecords();
  for (const u of updates) r.observe(u);
  return r;
};
const shown = (r: CallRecords, id = "x") => permissionDisplay(r, ask(id));
const hidden = (reason: string, id = "x") => ({
  toolName: `muse tool (operation not shown: ${reason})`,
  input: { tool_call_id: id },
});
const omitted = (reason: string) => ({ ...hidden(reason), omitted: true });

describe("permission display records", () => {
  it("shows a live call's title and input with the id", () => {
    expect(shown(records(call("x", { title: "bash ls", rawInput: { command: "ls" } }))))
      .toEqual({ toolName: "bash ls", input: { command: "ls", tool_call_id: "x" } });
  });

  it("follows an update that states a value and keeps what it omits", () => {
    const r = records(call("x", { title: "A", rawInput: { a: 1 } }),
      change("x", { rawInput: { b: 2 } }));
    expect(shown(r)).toEqual({ toolName: "A", input: { b: 2, tool_call_id: "x" } });
    r.observe(change("x", { title: "B", status: "in_progress" }));
    expect(shown(r)).toEqual({ toolName: "B", input: { b: 2, tool_call_id: "x" } });
  });

  it("does not let a later update move a value already handed out", () => {
    const r = records(call("x", { rawInput: { a: 1 } }), call("y", { rawInput: { a: 2 } }));
    const first = shown(r, "x");
    r.observe(change("x", { rawInput: { a: 9 } }));
    expect(first.input).toEqual({ a: 1, tool_call_id: "x" });
    expect(shown(r, "y").input).toEqual({ a: 2, tool_call_id: "y" });
  });

  it("keeps a repeated identical announcement and marks a different one", () => {
    expect(shown(records(call("x"), call("x"))).toolName).toBe("t");
    expect(shown(records(call("x"), call("x", { rawInput: { a: 2 } }))))
      .toEqual(hidden("conflicting records"));
  });

  it.each([
    ["finished", [call("x"), change("x", { status: "completed" })], "no live call"],
    ["failed", [call("x"), change("x", { status: "failed" })], "no live call"],
    ["announced already finished", [call("x", { status: "failed" })], "no live call"],
    ["not announced", [], "no live call"],
    ["only updated", [change("x", { title: "t", rawInput: { a: 1 } })], "no live call"],
    ["re-announced after it finished, same content",
      [call("x"), change("x", { status: "completed" }), call("x")], "conflicting records"],
    ["re-announced after it finished, other content",
      [call("x"), change("x", { status: "failed" }), call("x", { rawInput: { z: 1 } })],
      "conflicting records"],
    ["finished after a conflict, then announced again",
      [call("x"), call("x", { rawInput: { z: 1 } }), change("x", { status: "completed" }),
        call("x")], "conflicting records"],
  ] as const)("hides a call that was %s", (_name, updates, reason) => {
    expect(shown(records(...updates))).toEqual(hidden(reason));
  });

  it("starts each turn with no records", () => {
    const r = records(call("x"));
    r.clear();
    expect(shown(r)).toEqual(hidden("no live call"));
  });

  it.each([
    ["no input", call("x", { rawInput: undefined })],
    ["a string input", call("x", { rawInput: "rm -rf /" })],
    ["an array input", call("x", { rawInput: [1] })],
    ["a null input", call("x", { rawInput: null })],
    ["a null title", call("x", { title: null })],
    ["a number title", call("x", { title: 3 })],
  ])("does not show a first announcement with %s", (_name, announcement) => {
    const r = records(announcement);
    expect(shown(r)).toEqual(hidden("input not reported"));
    r.observe(change("x", { title: "late", rawInput: { c: 1 } }));
    expect(shown(r)).toEqual({ toolName: "late", input: { c: 1, tool_call_id: "x" } });
  });

  // (g1)-(g3): a null in an update is not read as "keep" or as "clear".
  it.each([
    ["g1 title null with a new input", { title: null, rawInput: { b: 2 } }],
    ["g2 new title with an input null", { title: "B", rawInput: null }],
  ])("%s: hides the call", (_name, fields) => {
    expect(shown(records(call("x", { title: "A", rawInput: { a: 1 } }),
      change("x", fields)))).toEqual(hidden("input not reported"));
  });

  it("g3: a mark made by a null stays through later values and an end", () => {
    const r = records(call("x"), change("x", { title: null }));
    r.observe(change("x", { title: "C", rawInput: { c: 1 } }));
    expect(shown(r)).toEqual(hidden("input not reported"));
    r.observe(change("x", { status: "completed" }));
    expect(shown(r)).toEqual(hidden("input not reported"));
    r.observe(call("x"));
    expect(shown(r)).toEqual(hidden("conflicting records"));
  });

  it("keeps an update's omitted field", () => {
    expect(shown(records(call("x", { title: "A" }), change("x", { rawInput: { b: 2 } }))))
      .toEqual({ toolName: "A", input: { b: 2, tool_call_id: "x" } });
  });
});

describe("permission display size", () => {
  const id = "x";
  // The finished input is `{...rawInput, tool_call_id}`, judged as the broker will.
  const filler = (extra: number) => "y".repeat(
    16_384 - Buffer.byteLength(JSON.stringify({ a: "", tool_call_id: id })) + extra);

  it("shows a finished input of exactly the limit", () => {
    const rawInput = { a: filler(0) };
    expect(fitsApprovalPayload({ ...rawInput, tool_call_id: id })).toBe(true);
    expect(shown(records(call(id, { rawInput }))).input).toEqual({ ...rawInput, tool_call_id: id });
  });

  it("hides an input that fits alone but exceeds the limit with the id", () => {
    const rawInput = { a: filler(1) };
    expect(fitsApprovalPayload(rawInput)).toBe(true);
    expect(shown(records(call(id, { rawInput })))).toEqual(omitted("too large"));
  });

  it("judges a long title apart from a small rawInput.tool_name (f)", () => {
    const title = "t".repeat(20_000);
    expect(shown(records(call(id, { title, rawInput: { tool_name: "x" } }))))
      .toEqual(omitted("too large"));
  });

  it("keeps the title as the name when rawInput has a tool_name key", () => {
    expect(shown(records(call(id, { title: "small", rawInput: { tool_name: "inner" } }))))
      .toEqual({ toolName: "small", input: { tool_name: "inner", tool_call_id: id } });
  });

  it("keeps the too-large mark through later updates and judges updates", () => {
    const r = records(call(id, { rawInput: { a: filler(1) } }),
      change(id, { rawInput: { a: 1 } }));
    expect(shown(r)).toEqual(omitted("too large"));
    const u = records(call(id), change(id, { rawInput: { a: filler(1) } }));
    expect(shown(u)).toEqual(omitted("too large"));
  });
});

describe("an oversized call stays marked as omitted", () => {
  const big = { a: "y".repeat(20_000) };
  const live = call("x");

  it.each([
    ["re-announced alike", [call("x", { rawInput: big }), call("x", { rawInput: big })], "conflicting records"],
    ["announced small, then large", [live, call("x", { rawInput: big })], "conflicting records"],
    ["announced large, then small", [call("x", { rawInput: big }), live], "conflicting records"],
    ["announced large and finished", [call("x", { rawInput: big, status: "completed" })], "no live call"],
    ["finished by a large update", [live, change("x", { rawInput: big, status: "completed" })], "no live call"],
    ["large with a null title", [live, change("x", { title: null, rawInput: big })], "input not reported"],
    ["large after a null mark", [live, change("x", { title: null }), change("x", { rawInput: big })], "input not reported"],
    ["large after it finished", [live, change("x", { status: "failed" }), change("x", { rawInput: big })], "no live call"],
    ["updated large, never announced", [change("x", { rawInput: big })], "no live call"],
    ["given a large title only", [live, change("x", { title: "t".repeat(20_000) })], "too large"],
  ] as const)("%s", (_name, updates, reason) => {
    const r = records(...updates);
    expect(shown(r)).toEqual(omitted(reason));
    // A request with a title but no input still hides what was dropped.
    expect(permissionDisplay(r, ask("x", { title: "own" })))
      .toEqual({ toolName: "own", input: { tool_call_id: "x" }, omitted: true });
  });

  it("only for its own id, in its turn, and without an input of the request", () => {
    const r = records(call("x", { rawInput: big }));
    expect(shown(r)).toEqual(omitted("too large"));
    // An input of its own is what the operator reads.
    expect(permissionDisplay(r, ask("x", { rawInput: { o: 1 } })))
      .toEqual({ toolName: "muse tool", input: { o: 1, tool_call_id: "x" } });
    // Another call and the next turn are unaffected.
    r.observe(call("y"));
    expect(shown(r, "y")).toEqual({ toolName: "t", input: { a: 1, tool_call_id: "y" } });
    r.clear();
    expect(shown(r)).toEqual(hidden("no live call"));
  });
});

describe("permission display of a request that states its own call", () => {
  it("shows its own title and input as before, never mixed with the records", () => {
    const r = records(call("x", { title: "recorded", rawInput: { r: 1 } }));
    expect(permissionDisplay(r, ask("x", { title: "own", rawInput: { o: 1 } })))
      .toEqual({ toolName: "own", input: { o: 1, tool_call_id: "x" } });
    expect(permissionDisplay(r, ask("x", { title: "own" })))
      .toEqual({ toolName: "own", input: { tool_call_id: "x" } });
    expect(permissionDisplay(r, ask("x", { rawInput: "text" })))
      .toEqual({ toolName: "muse tool", input: { tool_call_id: "x" } });
  });

  it("reads null as stating nothing", () => {
    expect(permissionDisplay(records(call("x")), ask("x", { title: null, rawInput: null })))
      .toEqual({ toolName: "t", input: { a: 1, tool_call_id: "x" } });
  });
});

describe("permission display through the host", () => {
  const dirs: string[] = [];
  const hosts: MuseHost[] = [];
  afterEach(async () => {
    for (const host of hosts.splice(0)) {
      host.close();
      await host.closed;
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function start(
    scripts: Record<string, { batch?: boolean; frames: unknown[] }>,
    decide: MuseHostOptions["decidePermission"],
  ) {
    const dir = mkdtempSync(join(process.env.KAOIRO_MUSE_TEST_ROOT!, "frames-"));
    dirs.push(dir);
    const framesFile = join(dir, "frames.json");
    const outcomesFile = join(dir, "outcomes.json");
    writeFileSync(framesFile, JSON.stringify(scripts));
    const host = new MuseHost({
      config: { ...config }, cwd: process.cwd(), personaPrompt: "PERSONA",
      send: () => {}, decidePermission: decide, executable,
      env: { ...process.env, KAOIRO_TEST_MUSE_FRAMES_FILE: framesFile,
        KAOIRO_TEST_MUSE_FRAMES_OUTCOMES_FILE: outcomesFile },
    });
    hosts.push(host);
    void host.run().catch(() => {});
    await vi.waitFor(() => expect(host.state).toBe("waiting_input"), { timeout: 5_000 });
    const outcomes = (name: string) =>
      JSON.parse(readFileSync(outcomesFile, "utf8"))[name];
    return { host, outcomes };
  }
  const allow = () => vi.fn(async (..._args: unknown[]) => ({ allow: true }));
  const args = (decide: ReturnType<typeof allow>) =>
    decide.mock.calls.map(([name, input]) => [name, input]);
  const selected = (optionId: string) => ({ outcome: "selected", optionId });

  it.each([
    ["bash", [bashCall, bashAsk], "bash touch /workspace/sh-marker",
      { command: "touch /workspace/sh-marker",
        tool_call_id: "01a2968a-9309-70c0-b3e9-25699ae6f38c" }],
    ["web_fetch", [webCall, webAsk],
      "web_fetch http://target.hisui-probe.test:8081/f-reject",
      { url: "http://target.hisui-probe.test:8081/f-reject",
        tool_call_id: "01a2968a-ae6b-7762-814d-2625fd6d9c08" }],
    ["MCP send_to_agent", [mcpCall, mcpAsk], "mcp__kaoiro__send_to_agent",
      { body: "SHOULD-NOT-ARRIVE", kind: "inform",
        to: "trial-d1d375cb01172fd7.AMDQ3bkLiwWW",
        tool_call_id: "01a2968c-7a7f-7d32-a69a-3c4238630eb3" }],
  ])("shows the recorded %s call in the request", async (_name, frames, title, input) => {
    const decide = allow();
    const { host, outcomes } = await start({ s: { frames } }, decide);
    await host.send("frames:s");
    expect(args(decide)).toEqual([[title, input]]);
    expect(outcomes("s")).toEqual([selected("allow_once")]);
  });

  it("answers by the operator's decision: reject picks the reject option", async () => {
    const decide = vi.fn(async (..._args: unknown[]) => ({ allow: false }));
    const { host, outcomes } = await start({ s: { frames: [bashCall, bashAsk] } }, decide);
    await host.send("frames:s");
    expect(outcomes("s")).toEqual([selected("abort")]);
  });

  it.each([[20_000, true], [10, false]])("tells the broker whether a %i byte input was dropped", async (size, dropped) => {
    const decide = allow();
    const large = structuredClone(bashCall);
    large.params.update.rawInput = { command: "y".repeat(size) };
    const { host } = await start({ s: { frames: [large, bashAsk] } }, decide);
    await host.send("frames:s");
    expect(decide.mock.calls.map((c) => c[3])).toEqual([{ omitted: dropped }]);
  });

  it("a request with no live call is still the operator's to answer (d)", async () => {
    const decide = allow();
    const { host, outcomes } = await start({ s: { frames: [bashAsk] } }, decide);
    await host.send("frames:s");
    expect(args(decide)).toEqual([[
      "muse tool (operation not shown: no live call)",
      { tool_call_id: "01a2968a-9309-70c0-b3e9-25699ae6f38c" }]]);
    expect(outcomes("s")).toEqual([selected("allow_once")]);
  });

  it("does not carry a call into the next turn (b)", async () => {
    const decide = allow();
    const { host } = await start({ one: { frames: [bashCall] }, two: { frames: [bashAsk] } },
      decide);
    await host.send("frames:one");
    await host.send("frames:two");
    expect(args(decide).map(([name]) => name))
      .toEqual(["muse tool (operation not shown: no live call)"]);
  });

  it("reads a request that arrives before its tool_call as having no live call", async () => {
    const decide = allow();
    const { host } = await start({ s: { frames: [bashAsk, bashCall] } }, decide);
    await host.send("frames:s");
    expect(args(decide).map(([name]) => name))
      .toEqual(["muse tool (operation not shown: no live call)"]);
  });

  it("handles a tool_call and its request that arrive in one write", async () => {
    const decide = allow();
    const { host } = await start({ s: { batch: true, frames: [bashCall, bashAsk] } }, decide);
    await host.send("frames:s");
    expect(args(decide).map(([name]) => name)).toEqual(["bash touch /workspace/sh-marker"]);
  });

  it("gives concurrent requests each its own call's content", async () => {
    const decide = allow();
    const { host, outcomes } = await start(
      { s: { batch: true, frames: [bashCall, mcpCall, bashAsk, mcpAsk] } }, decide);
    await host.send("frames:s");
    expect(args(decide).map(([name]) => name).sort())
      .toEqual(["bash touch /workspace/sh-marker", "mcp__kaoiro__send_to_agent"]);
    expect(outcomes("s")).toHaveLength(2);
  });
});
