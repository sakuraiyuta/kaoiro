import "../../../scripts/test/fixtures/test-isolation.mjs";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { describe, expect, it } from "vitest";
import { PermissionBroker, type Envelope, type WrapperConfig } from "@kaoiro/agent-common";
import { answerPermission, type CallEntry, type RelayResult, type RelayTurn } from "../src/permission_relay.js";

const SESSION = "session-1";
const OPTIONS = [
  { optionId: "allow", name: "Allow", kind: "allow_once" as const },
  { optionId: "deny", name: "Deny", kind: "reject_once" as const },
];

/** A turn whose state the test changes directly, with the real broker. */
function rig(asks: "relay" | "reject" = "relay") {
  const sent: Envelope[] = [];
  const broker = new PermissionBroker({ config: { agent_id: "a1" } as WrapperConfig, send: (envelope) => sent.push(envelope) });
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
    ownTool: (name) => name === "mcp_kaoiro_whoami" || name === "mcp_kaoiro_request_session_reset",
    beginLease: () => {
      if (state.leaseRefused) return null;
      state.leases += 1;
      return `lease-${state.leases}`;
    },
    endLease: () => { state.leases -= 1; },
    decide: (title, input, signal) => {
      state.decides += 1;
      return broker.decide(title, input, signal);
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
  const live = (callId: string, name: string | undefined): CallEntry => {
    const entry: CallEntry = { name, state: "live" };
    state.calls.set(callId, entry);
    return entry;
  };
  const ask = (callId: string, name: string | undefined, options: { sessionId?: string; choices?: unknown[]; signal?: AbortSignal } = {}) => {
    current = callId;
    const request = {
      sessionId: options.sessionId ?? SESSION,
      toolCall: { toolCallId: callId, ...(name === undefined ? {} : { name }), title: name ?? "tool", rawInput: { CommandLine: "ls" } },
      options: options.choices ?? OPTIONS,
    } as unknown as RequestPermissionRequest;
    return answerPermission(turn, request, options.signal ?? new AbortController().signal);
  };
  /** Answers one of the broker's requests (the newest by default) as the operator. */
  const operator = (allow: boolean, which = -1): void => {
    const request = sent.filter((envelope) => envelope.type === "permission_request").at(which)!;
    broker.resolve({ request_id: (request.payload as { request_id: string }).request_id, allow });
  };
  const prompted = (): number => sent.filter((envelope) => envelope.type === "permission_request").length;
  return { state, live, ask, operator, prompted, sent };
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
    ["a foreign entry", (r: ReturnType<typeof rig>) => { r.state.calls.set("c1", { name: "run_command", state: "foreign" }); }],
    ["a retired entry", (r: ReturnType<typeof rig>) => { r.state.calls.set("c1", { name: "run_command", state: "retired" }); }],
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
      r.state.calls.set("m1", { name: "mcp_kaoiro_whoami", state });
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
