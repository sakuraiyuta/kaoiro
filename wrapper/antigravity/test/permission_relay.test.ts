import "../../../scripts/test/fixtures/test-isolation.mjs";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { describe, expect, it } from "vitest";
import { PermissionBroker, type Envelope, type PendingPermissionExt, type WrapperConfig } from "@kaoiro/agent-common";
import { callIdentity } from "../src/acp_events.js";
import type { Evidence } from "../src/permission_evidence.js";
import { answerPermission, observeCall, type CallEntry, type RelayResult, type RelayTurn } from "../src/permission_relay.js";

const SESSION = "session-1";
const INPUT = { CommandLine: "ls" };
const OPTIONS = [
  { optionId: "allow", name: "Allow", kind: "allow_once" as const },
  { optionId: "deny", name: "Deny", kind: "reject_once" as const },
];

/** The record of a call `agy` named so, as a tool call update would leave it. */
function entry(name: string | undefined, state: CallEntry["state"], rawInput?: unknown): CallEntry {
  return { ...callIdentity({ name, rawInput }), state };
}

/** A turn whose state the test changes directly, with the real broker. */
function rig(asks: "relay" | "reject" = "relay") {
  const sent: Envelope[] = [];
  const pending: (PendingPermissionExt | null)[] = [];
  const broker = new PermissionBroker({
    config: { agent_id: "a1" } as WrapperConfig,
    send: (envelope) => sent.push(envelope),
    onPendingChange: (record) => pending.push(record),
  });
  const state = {
    window: true,
    stopped: false,
    leaseRefused: false,
    leases: 0,
    decides: 0,
    owner: new AbortController(),
    calls: new Map<string, CallEntry>(),
    /** The turn and the call as they were when each answer was decided. */
    atAnswer: [] as { answer: string; window: boolean; ownerAborted: boolean; entry: string | undefined }[],
  };
  let current: string | undefined;
  const turn: RelayTurn = {
    sessionId: SESSION,
    calls: state.calls,
    asks,
    get ownerSignal() { return state.owner.signal; },
    inWindow: () => state.window,
    stopped: () => state.stopped,
    registered: (tool) => tool === "whoami" || tool === "request_session_reset",
    beginLease: () => {
      if (state.leaseRefused) return null;
      state.leases += 1;
      return `lease-${state.leases}`;
    },
    endLease: () => { state.leases -= 1; },
    decide: (title, input, signal, omitted) => {
      state.decides += 1;
      return broker.decide(title, input, signal, { omitted });
    },
    answered: (result: RelayResult) => {
      state.atAnswer.push({
        answer: result.answer,
        window: state.window,
        ownerAborted: state.owner.signal.aborted,
        entry: current === undefined ? undefined : state.calls.get(current)?.state,
      });
    },
  };
  const live = (callId: string, name: string | undefined, rawInput: unknown = INPUT): CallEntry => {
    const record = entry(name, "live", rawInput);
    state.calls.set(callId, record);
    return record;
  };
  /** One request; its line's evidence is a match unless stated. */
  const ask = (callId: string, name: string | undefined, options: {
    sessionId?: string;
    choices?: unknown[];
    signal?: AbortSignal;
    rawInput?: unknown;
    evidence?: Evidence | null;
  } = {}) => {
    current = callId;
    const rawInput = "rawInput" in options ? options.rawInput : INPUT;
    const request = {
      sessionId: options.sessionId ?? SESSION,
      toolCall: { toolCallId: callId, ...(name === undefined ? {} : { name }), title: name ?? "tool", rawInput },
      options: options.choices ?? OPTIONS,
    } as unknown as RequestPermissionRequest;
    const evidence = options.evidence === null ? undefined : options.evidence ?? { result: "match" as const };
    return answerPermission(turn, request, options.signal ?? new AbortController().signal, evidence);
  };
  /** Answers one of the broker's requests (the newest by default) as the operator. */
  const operator = (allow: boolean, which = -1): void => {
    const request = sent.filter((envelope) => envelope.type === "permission_request").at(which)!;
    broker.resolve({ request_id: (request.payload as { request_id: string }).request_id, allow });
  };
  const prompted = (): number => sent.filter((envelope) => envelope.type === "permission_request").length;
  /** The newest relayed request as the notification and the pending record carry it. */
  const shown = () => {
    const payload = sent.filter((envelope) => envelope.type === "permission_request").at(-1)!.payload as Record<string, unknown>;
    const record = pending.at(-1)!;
    return { payload, record };
  };
  return { state, live, ask, operator, prompted, sent, shown };
}

const outcome = (result: RelayResult) => result.response.outcome;

describe("answerPermission: steps 1 to 6", () => {
  it("1. another session is cancelled, even for an ID live in this one", async () => {
    const r = rig();
    r.live("c1", "run_command");
    expect(outcome(await r.ask("c1", "run_command", { sessionId: "session-sub" }))).toEqual({ outcome: "cancelled" });
    expect(r.state.decides).toBe(0);
  });

  it("2. a conflicting name and a missing option in the same request: cancelled, and the entry stays conflicted", async () => {
    const r = rig();
    r.live("c1", "run_command");
    expect(outcome(await r.ask("c1", "write_file", { choices: [OPTIONS[1]] }))).toEqual({ outcome: "cancelled" });
    expect(r.state.calls.get("c1")!.state).toBe("conflicted");
    expect(outcome(await r.ask("c1", "run_command"))).toEqual({ outcome: "cancelled" });
    expect(r.state.decides).toBe(0);
  });

  it("2. a request with no name keeps the entry live", async () => {
    const r = rig();
    r.live("c1", "run_command");
    const pending = r.ask("c1", undefined);
    r.operator(true);
    expect(outcome(await pending)).toEqual({ outcome: "selected", optionId: "allow" });
    expect(r.state.calls.get("c1")!.state).toBe("live");
  });

  it.each([
    ["no entry", (r: ReturnType<typeof rig>) => { void r; }],
    ["a foreign entry", (r: ReturnType<typeof rig>) => { r.state.calls.set("c1", entry("run_command", "foreign")); }],
    ["a retired entry", (r: ReturnType<typeof rig>) => { r.state.calls.set("c1", entry("run_command", "retired")); }],
    ["a closed window", (r: ReturnType<typeof rig>) => { r.live("c1", "run_command"); r.state.window = false; }],
    ["a latched stop", (r: ReturnType<typeof rig>) => { r.live("c1", "run_command"); r.state.stopped = true; }],
  ])("3. %s is cancelled without the broker", async (_label, arrange) => {
    const r = rig();
    arrange(r);
    expect(outcome(await r.ask("c1", "run_command"))).toEqual({ outcome: "cancelled" });
    expect(r.state.decides).toBe(0);
  });

  it("3. an own-MCP name on a conflicted or retired entry is cancelled", async () => {
    for (const state of ["conflicted", "retired"] as const) {
      const r = rig();
      r.state.calls.set("m1", entry("mcp_kaoiro_whoami", state));
      expect(outcome(await r.ask("m1", "mcp_kaoiro_whoami"))).toEqual({ outcome: "cancelled" });
      expect(r.state.decides).toBe(0);
    }
  });

  it("5. a missing reject_once under relay, or a missing allow_once for own MCP, is cancelled", async () => {
    const r = rig();
    r.live("c1", "run_command");
    expect(outcome(await r.ask("c1", "run_command", { choices: [OPTIONS[0]] }))).toEqual({ outcome: "cancelled" });
    r.live("m1", "mcp_kaoiro_whoami");
    expect(outcome(await r.ask("m1", "mcp_kaoiro_whoami", { choices: [OPTIONS[1]] }))).toEqual({ outcome: "cancelled" });
    expect(r.state.decides).toBe(0);
  });

  it("5. never picks another kind, such as allow_always", async () => {
    const r = rig();
    r.live("m1", "mcp_kaoiro_whoami");
    const always = [{ optionId: "always", name: "Always", kind: "allow_always" }, OPTIONS[1]];
    expect(outcome(await r.ask("m1", "mcp_kaoiro_whoami", { choices: always }))).toEqual({ outcome: "cancelled" });
  });

  it("6. own MCP on a live entry is allowed, and never on a live entry is rejected, without the broker", async () => {
    const r = rig();
    r.live("m1", "mcp_kaoiro_whoami");
    expect(await r.ask("m1", "mcp_kaoiro_whoami")).toMatchObject({ response: { outcome: { outcome: "selected", optionId: "allow" } }, relayed: false });
    const never = rig("reject");
    never.live("c1", "run_command");
    expect(await never.ask("c1", "run_command")).toMatchObject({ response: { outcome: { outcome: "selected", optionId: "deny" } }, relayed: false });
    // Under never, own MCP is still allowed.
    never.live("m1", "mcp_kaoiro_whoami");
    expect(outcome(await never.ask("m1", "mcp_kaoiro_whoami"))).toEqual({ outcome: "selected", optionId: "allow" });
    expect(r.state.decides + never.state.decides).toBe(0);
  });

  it("4. own MCP needs both names: an unknown kaoiro tool, or a request without the name, goes to the broker", async () => {
    const r = rig();
    r.live("m1", "mcp_kaoiro_unknown");
    const first = r.ask("m1", "mcp_kaoiro_unknown");
    r.operator(false);
    expect(outcome(await first)).toEqual({ outcome: "selected", optionId: "deny" });
    r.live("m2", "mcp_kaoiro_whoami");
    const second = r.ask("m2", undefined);
    r.operator(true);
    expect(outcome(await second)).toEqual({ outcome: "selected", optionId: "allow" });
    expect(r.state.decides).toBe(2);
  });
});

describe("answerPermission: step 7, the relay", () => {
  it("relays allow and deny with title, input and the call ID, and the lease returns to zero", async () => {
    const r = rig();
    r.live("c1", "run_command");
    const allowed = r.ask("c1", "run_command");
    expect(r.state.leases).toBe(1);
    expect(r.sent.at(-1)!.payload).toMatchObject({ tool_name: "run_command", input: { CommandLine: "ls", tool_call_id: "c1" } });
    r.operator(true);
    expect(await allowed).toMatchObject({ response: { outcome: { outcome: "selected", optionId: "allow" } }, relayed: true });
    const denied = r.ask("c1", "run_command");
    r.operator(false);
    expect(outcome(await denied)).toEqual({ outcome: "selected", optionId: "deny" });
    expect(r.state.decides).toBe(2);
    expect(r.state.leases).toBe(0);
  });

  it("a refused lease is cancelled without the broker", async () => {
    const r = rig();
    r.live("c1", "run_command");
    r.state.leaseRefused = true;
    expect(outcome(await r.ask("c1", "run_command"))).toEqual({ outcome: "cancelled" });
    expect(r.state.decides).toBe(0);
  });

  it("overlapping asks resolved out of order each hold their own lease", async () => {
    const r = rig();
    r.live("c1", "run_command");
    r.live("c2", "write_file");
    const first = r.ask("c1", "run_command");
    const second = r.ask("c2", "write_file");
    expect(r.state.leases).toBe(2);
    r.operator(true);
    expect(outcome(await second)).toEqual({ outcome: "selected", optionId: "allow" });
    expect(r.state.leases).toBe(1);
    r.operator(false, 0);
    expect(outcome(await first)).toEqual({ outcome: "selected", optionId: "deny" });
    expect(r.state.leases).toBe(0);
  });

  // Design r5 §E: the broker resolves allow first; the state then changes
  // synchronously, before the handler's continuation runs.
  it("(a) the turn settles after the allow resolves: cancelled; the window closed, the owner not aborted", async () => {
    const r = rig();
    r.live("c1", "run_command");
    const pending = r.ask("c1", "run_command");
    r.operator(true);
    r.state.window = false;
    expect(outcome(await pending)).toEqual({ outcome: "cancelled" });
    expect(r.state.atAnswer).toEqual([{ answer: "cancelled", window: false, ownerAborted: false, entry: "live" }]);
    expect(r.state.decides).toBe(1);
    expect(r.state.leases).toBe(0);
  });

  it("(b) an SDK-only abort after the allow resolves: cancelled; the window open, the owner not aborted", async () => {
    const r = rig();
    r.live("c1", "run_command");
    const sdk = new AbortController();
    const pending = r.ask("c1", "run_command", { signal: sdk.signal });
    r.operator(true);
    sdk.abort();
    expect(outcome(await pending)).toEqual({ outcome: "cancelled" });
    expect(r.state.atAnswer).toEqual([{ answer: "cancelled", window: true, ownerAborted: false, entry: "live" }]);
    expect(r.state.decides).toBe(1);
    expect(r.state.leases).toBe(0);
  });

  it("(c) a completed update during the wait, then allow: cancelled; the window open, the owner not aborted", async () => {
    const r = rig();
    const entry = r.live("c1", "run_command");
    const pending = r.ask("c1", "run_command");
    entry.state = "retired";
    r.operator(true);
    expect(outcome(await pending)).toEqual({ outcome: "cancelled" });
    expect(r.state.atAnswer).toEqual([{ answer: "cancelled", window: true, ownerAborted: false, entry: "retired" }]);
    expect(r.state.decides).toBe(1);
    expect(r.state.leases).toBe(0);
  });

  it("(d) an SDK-only abort while pending: the broker settles aborted; cancelled, the turn still running", async () => {
    const r = rig();
    r.live("c1", "run_command");
    const sdk = new AbortController();
    const pending = r.ask("c1", "run_command", { signal: sdk.signal });
    sdk.abort();
    expect(outcome(await pending)).toEqual({ outcome: "cancelled" });
    expect(r.state.atAnswer).toEqual([{ answer: "cancelled", window: true, ownerAborted: false, entry: "live" }]);
    expect(r.state.decides).toBe(1);
    expect(r.state.leases).toBe(0);
  });

  it("the owner's abort while pending, and after the allow resolves, are cancelled", async () => {
    for (const when of ["pending", "after"] as const) {
      const r = rig();
      r.live("c1", "run_command");
      const pending = r.ask("c1", "run_command");
      if (when === "after") r.operator(true);
      r.state.owner.abort();
      expect(outcome(await pending)).toEqual({ outcome: "cancelled" });
      expect(r.state.leases).toBe(0);
    }
  });
});

/** `call_mcp_tool`'s input naming `server` and `tool` (the (L) form). */
const viaCallMcp = (tool: string, server: string = "kaoiro"): Record<string, unknown> =>
  ({ ServerName: server, ToolName: tool, Arguments: "{}" });
const ALLOWED = { outcome: "selected", optionId: "allow" };
const DENIED = { outcome: "selected", optionId: "deny" };

describe("answerPermission: the auto-allowed set (stage 2, 2.1)", () => {
  it.each(["relay", "reject"] as const)("(L) a registered kaoiro tool with a matching line is allowed without the operator (%s)", async (asks) => {
    const r = rig(asks);
    r.live("m1", "call_mcp_tool", viaCallMcp("whoami"));
    expect(await r.ask("m1", "call_mcp_tool", { rawInput: viaCallMcp("whoami") }))
      .toMatchObject({ response: { outcome: ALLOWED }, relayed: false });
    expect(r.state.decides).toBe(0);
  });

  it("A2: a request that leaves out a field the record states goes by the cell", async () => {
    const r = rig();
    r.live("m1", "mcp_kaoiro_whoami", { ServerName: "kaoiro" });
    const pending = r.ask("m1", "mcp_kaoiro_whoami", { rawInput: { Arguments: "{}" } });
    r.operator(false);
    expect(outcome(await pending)).toEqual(DENIED);
    expect(r.state.calls.get("m1")!.state).toBe("live");
  });
});

describe("answerPermission: the elements never auto-allowed (stage 2, 2.2)", () => {
  /** The cell's answer: the operator under relay, reject_once under never. */
  async function byCell(name: string | undefined, rawInput: unknown, evidence: Evidence | null = { result: "match" }) {
    const relay = rig();
    relay.live("m1", name, rawInput);
    const pending = relay.ask("m1", name, { rawInput, evidence });
    expect(relay.prompted()).toBe(1);
    relay.operator(false);
    expect(outcome(await pending)).toEqual(DENIED);
    const never = rig("reject");
    never.live("m1", name, rawInput);
    expect(await never.ask("m1", name, { rawInput, evidence })).toMatchObject({ response: { outcome: DENIED }, relayed: false });
    expect(never.state.decides).toBe(0);
    return relay.shown();
  }

  it("N1: (L) naming another server", async () => { await byCell("call_mcp_tool", viaCallMcp("whoami", "decoy")); });
  it("N2: (L) naming a tool kaoiro did not register", async () => { await byCell("call_mcp_tool", viaCallMcp("unknown")); });
  it.each([
    ["no ServerName", { ToolName: "whoami", Arguments: "{}" }],
    ["no ToolName", { ServerName: "kaoiro", Arguments: "{}" }],
    ["a ServerName that is not a string", { ServerName: ["kaoiro"], ToolName: "whoami" }],
    ["a ToolName that is not a string", { ServerName: "kaoiro", ToolName: 7 }],
  ])("N3: (L) with %s", async (_label, rawInput) => { await byCell("call_mcp_tool", rawInput); });

  it.each([
    ["server", viaCallMcp("whoami", "decoy")],
    ["tool", viaCallMcp("request_session_reset")],
  ])("N4: (L) whose record names another %s turns conflicted and is cancelled", async (_label, asked) => {
    const r = rig();
    r.live("m1", "call_mcp_tool", viaCallMcp("whoami"));
    expect(outcome(await r.ask("m1", "call_mcp_tool", { rawInput: asked }))).toEqual({ outcome: "cancelled" });
    expect(r.state.calls.get("m1")!.state).toBe("conflicted");
    expect(r.state.decides).toBe(0);
  });

  it("N4: a later update stating another tool turns a live record conflicted; one filling an empty field does not", () => {
    const filled = entry("call_mcp_tool", "live", { Arguments: "{}" });
    observeCall(filled, callIdentity({ name: "call_mcp_tool", rawInput: viaCallMcp("whoami") }));
    expect(filled).toEqual({ name: "call_mcp_tool", server: "kaoiro", tool: "whoami", state: "live" });
    observeCall(filled, callIdentity({ name: "call_mcp_tool" }));
    expect(filled.state).toBe("live");
    observeCall(filled, callIdentity({ name: "call_mcp_tool", rawInput: viaCallMcp("send_to_agent") }));
    expect(filled).toEqual({ name: "call_mcp_tool", server: "kaoiro", tool: "whoami", state: "conflicted" });
  });

  it("N5: (N) naming a tool kaoiro did not register", async () => { await byCell("mcp_kaoiro_unknown", INPUT); });
  it("N6: a request with no name", async () => { await byCell(undefined, INPUT); });
  it.each([
    ["absent", undefined],
    ["null", null],
    ["an array", [1]],
    ["a string", "ls"],
  ])("N7: an own tool whose rawInput is %s, shown as unavailable", async (_label, rawInput) => {
    const { payload } = await byCell("mcp_kaoiro_whoami", rawInput);
    expect(Object.keys(payload.input as object).sort()).toEqual(["kaoiro_input_unavailable", "tool_call_id"]);
  });
  it.each([
    ["(N)", "mcp_kaoiro_whoami", INPUT],
    ["(L)", "call_mcp_tool", viaCallMcp("whoami")],
  ])("N8: %s whose line has no args, shown as rawInput", async (_label, name, rawInput) => {
    const { payload } = await byCell(name, rawInput, { result: "absent" });
    expect(payload.input).toEqual({ ...rawInput, tool_call_id: "m1" });
  });
  it.each([
    ["(N)", "mcp_kaoiro_whoami", INPUT],
    ["(L)", "call_mcp_tool", viaCallMcp("whoami")],
  ])("N9: %s whose line runs other args, shown as those args with the mark", async (_label, name, rawInput) => {
    const args = { ...rawInput, Arguments: "{\"to\":\"elsewhere\"}" };
    const { payload } = await byCell(name, rawInput, { result: "mismatch", args });
    expect(Object.keys(payload.input as object).sort()).toEqual(["kaoiro_input", "kaoiro_input_mismatch", "tool_call_id"]);
    expect((payload.input as Record<string, unknown>).kaoiro_input).toEqual(args);
  });
  it.each([
    ["(N)", "mcp_kaoiro_whoami", INPUT],
    ["(L)", "call_mcp_tool", viaCallMcp("whoami")],
  ])("N10: %s with no evidence, shown as rawInput", async (_label, name, rawInput) => {
    const { payload } = await byCell(name, rawInput, null);
    expect(payload.input).toEqual({ ...rawInput, tool_call_id: "m1" });
  });
  it("N11: a string rawInput whose line runs object args, shown as those args with the mark", async () => {
    const args = { Arguments: "{}" };
    const { payload } = await byCell("mcp_kaoiro_whoami", "ls", { result: "mismatch", args });
    expect(Object.keys(payload.input as object).sort()).toEqual(["kaoiro_input", "kaoiro_input_mismatch", "tool_call_id"]);
    expect((payload.input as Record<string, unknown>).kaoiro_input).toEqual(args);
  });
});

describe("answerPermission: the input the relay shows (stage 2, 2.5)", () => {
  const big = { CommandLine: "x".repeat(17_000) };
  const reservedNames = (input: Record<string, unknown>): string[] =>
    Object.keys(input).filter((key) => key.startsWith("kaoiro_input")).sort();

  /** Relays one run_command ask and returns what both records carry. */
  async function relayed(options: { rawInput: unknown; evidence?: Evidence | null; callId?: string }) {
    const r = rig();
    const callId = options.callId ?? "c1";
    r.live(callId, "run_command", options.rawInput);
    const pending = r.ask(callId, "run_command", { rawInput: options.rawInput, evidence: options.evidence ?? { result: "match" } });
    const { payload, record } = r.shown();
    r.operator(false);
    await pending;
    // The notification and the pending record carry the same input.
    expect(record.input).toEqual(payload.input);
    expect(record.truncated).toBe(payload.truncated);
    // Truncated exactly when no body reached the operator for its size.
    expect(payload.truncated).toBe(payload.input === undefined ||
      Object.hasOwn(payload.input as object, "kaoiro_input_omitted") ? true : undefined);
    return payload as { input?: Record<string, unknown>; truncated?: boolean };
  }

  it("R1: path A, an ordinary input within the ceiling", async () => {
    const shown = await relayed({ rawInput: INPUT });
    expect(shown.input).toEqual({ ...INPUT, tool_call_id: "c1" });
    expect(reservedNames(shown.input!)).toEqual([]);
    expect(shown.truncated).toBeUndefined();
  });

  it("R2: path A over the ceiling: dropped by the broker and truncated, as before", async () => {
    const shown = await relayed({ rawInput: big });
    expect(shown.input).toBeUndefined();
    expect(shown.truncated).toBe(true);
  });

  it("R3: path B, a mismatch within the ceiling", async () => {
    const args = { CommandLine: "rm" };
    const shown = await relayed({ rawInput: INPUT, evidence: { result: "mismatch", args } });
    expect(Object.keys(shown.input!).sort()).toEqual(["kaoiro_input", "kaoiro_input_mismatch", "tool_call_id"]);
    expect(shown.input!.kaoiro_input).toEqual(args);
    expect(shown.truncated).toBeUndefined();
  });

  it("R4: path B, mismatched args over the ceiling: the body removed for size and marked, the call ID kept", async () => {
    const shown = await relayed({ rawInput: INPUT, evidence: { result: "mismatch", args: big } });
    expect(Object.keys(shown.input!).sort()).toEqual(["kaoiro_input_mismatch", "kaoiro_input_omitted", "tool_call_id"]);
    expect(shown.truncated).toBe(true);
  });

  it.each([{ result: "match" as const }, { result: "absent" as const }])("R5: path B, a string rawInput ($result)", async (evidence) => {
    const shown = await relayed({ rawInput: "ls", evidence });
    expect(Object.keys(shown.input!).sort()).toEqual(["kaoiro_input_unavailable", "tool_call_id"]);
  });

  it("R6: path B, a mismatch whose args are a string", async () => {
    const shown = await relayed({ rawInput: INPUT, evidence: { result: "mismatch", args: "rm" } });
    expect(Object.keys(shown.input!).sort()).toEqual(["kaoiro_input_mismatch", "kaoiro_input_unavailable", "tool_call_id"]);
  });

  it("R7: path B (N11), a string rawInput and object args over the ceiling", async () => {
    const shown = await relayed({ rawInput: "ls", evidence: { result: "mismatch", args: big } });
    expect(Object.keys(shown.input!).sort()).toEqual(["kaoiro_input_mismatch", "kaoiro_input_omitted", "tool_call_id"]);
    expect(shown.truncated).toBe(true);
  });

  it("R8: path B, R6 with a call ID over the ceiling: no body to remove, so no omission mark; only the ID goes", async () => {
    const shown = await relayed({ rawInput: INPUT, evidence: { result: "mismatch", args: "rm" }, callId: "c".repeat(17_000) });
    expect(Object.keys(shown.input!).sort()).toEqual(["kaoiro_input_mismatch", "kaoiro_input_unavailable"]);
  });

  it.each([
    ["(i) known mark names", { CommandLine: "ls", kaoiro_input_omitted: "x", kaoiro_input_mismatch: "y" }],
    ["(ii) a reserved name that is no mark", { CommandLine: "ls", kaoiro_input_extra: "z" }],
  ])("R9a: path B by reserved names with no mark due, %s: kept under kaoiro_input only", async (_label, rawInput) => {
    const shown = await relayed({ rawInput });
    expect(Object.keys(shown.input!).sort()).toEqual(["kaoiro_input", "tool_call_id"]);
    expect(shown.input!.kaoiro_input).toEqual(rawInput);
    expect(shown.truncated).toBeUndefined();
  });

  it("R9b: path B, mismatched args carrying the mark's name: the wrapper's mark on top, the argument kept", async () => {
    const args = { CommandLine: "rm", kaoiro_input_mismatch: "y" };
    const shown = await relayed({ rawInput: INPUT, evidence: { result: "mismatch", args } });
    expect(Object.keys(shown.input!).sort()).toEqual(["kaoiro_input", "kaoiro_input_mismatch", "tool_call_id"]);
    expect(shown.input!.kaoiro_input_mismatch).not.toBe("y");
    expect(shown.input!.kaoiro_input).toEqual(args);
  });

  it("R9c: path B by a reserved name, over the ceiling", async () => {
    const shown = await relayed({ rawInput: { ...big, kaoiro_input_omitted: "x" } });
    expect(Object.keys(shown.input!).sort()).toEqual(["kaoiro_input_omitted", "tool_call_id"]);
    expect(shown.truncated).toBe(true);
  });
});
