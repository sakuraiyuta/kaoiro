import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it, vi } from "vitest";
import { InterAgentTool, type InterAgentToolOptions } from "../src/inter_agent.js";
import type { Envelope, InterAgentMessagePayload, WrapperConfig } from "../src/types.js";

type Outcome = "accepted" | "rejected" | "unknown";
const config: WrapperConfig = { agent_id: "self", persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P", server_url: "ws://unused" };
const identity = { incarnation: "inc", generation: "gen" };
const failed = { code: "api_error" as const, message: "API request failed" };
const flush = () => new Promise<void>(resolve => { setImmediate(resolve); });

function input(seq: number, cid = "X"): Envelope {
  return { version: "0", agent_id: "peer", persona: config.persona, display_name: "Peer", ts: "2026-12-25T00:00:00Z",
    type: "inter_agent_message", state: "thinking", ext: {}, delivery_seq: seq,
    payload: { to: "self", conversation_id: cid, turn_number: seq, kind: "request", body: `input-${seq}`,
      owner: { kind: "user", id: "operator" }, meta: { done: false, propose_next: "" }, new_conversation: false,
      notice_attribution: "v1" } satisfies InterAgentMessagePayload } as Envelope;
}

/** Holds every reply until the test decides it; notices are accepted at once. */
function fixture(options: Partial<InterAgentToolOptions> & { basis?: boolean } = {}) {
  const pushed: InterAgentMessagePayload[] = [], diagnostics: Record<string, unknown>[] = [];
  const undecided: Array<{ resolve: (outcome: Outcome) => void; reject: (error: Error) => void }> = [];
  const { basis = true, ...overrides } = options;
  let active: string | null = "T";
  const tool = new InterAgentTool({ config, getState: () => "thinking", send: () => {},
    ...(basis ? { replyBasisMode: () => "v1" as const } : { getActiveInterAgentTurnToken: () => active }),
    noticeAttributionMode: () => "v1", onReplyDiagnostic: event => { diagnostics.push(event); },
    sendInterAgent: envelope => {
      const payload = envelope.payload as unknown as InterAgentMessagePayload;
      pushed.push(payload);
      if (payload.error) return Promise.resolve({ kind: "accepted", stamp: null });
      return new Promise((resolve, reject) => {
        undecided.push({ reject, resolve: kind => resolve(kind === "accepted" ? { kind, stamp: null } : { kind, reason: "refused" }) });
      });
    }, ...overrides });
  const deliver = (notices: Envelope[]) => { for (const notice of notices) tool.sendInternalNotice(notice); };
  const root = (seq = 1, token = "T", cid = "X") => {
    tool.observeInbound(cid, seq);
    expect(tool.notePendingInjection(input(seq, cid), token, { ...identity, batchId: `root-${seq}` })).toBe(true);
  };
  const begin = (token: string, inputs: Envelope[]) => { tool.prepareReplyInput(token, inputs); tool.beginReplyInput(token); };
  const steer = (seq: number, cid = "X") => {
    const fold = tool.prepareFoldInput("T", [input(seq, cid)], identity)!;
    expect(tool.noteSteerAttempt(input(seq, cid), "T", `steer-${seq}`, identity)).toBe(true);
    expect(fold.activate()).toBe(true);
    return fold.authorizations[0]!;
  };
  const reply = (extra: object = {}, token = "T", cid = "X") => tool.invoke(
    { to: "peer", conversation_id: cid, kind: "response", body: "reply", ...extra }, { origin: { token } });
  const end = (error: typeof failed | undefined, cids = ["X"], token = "T") => {
    tool.endReplyInput(token); active = null;
    deliver(tool.endSteeredTurn(token, cids, error));
  };
  const settle = (seq: number, result: "corroborated" | "uncertain") => deliver(tool.settleSteerInjection("T", seq, result, identity));
  const notices = () => pushed.filter(payload => payload.error);
  const covered = () => notices().map(({ error }) => [error!.code, error!.affected_deliveries?.map(entry => entry.delivery_seq) ?? null]);
  const settled = () => {
    expect(tool.heldFailureCount).toBe(0);
    expect(tool.hasPendingSteerPeer("peer")).toBe(false);
    expect(tool.hasUnreconciledRootPeer("peer")).toBe(false);
  };
  return { tool, pushed, diagnostics, undecided, deliver, root, begin, steer, reply, end, settle, notices, covered, settled,
    activate: (token: string | null) => { active = token; } };
}

describe("turn end (E), steer result (S) and send outcome (A) in every order", () => {
  // Expected coverage when the reply did not reach the peer. A reply that did,
  // or may have, answers both inputs, whatever the order.
  const owed = {
    failure: { corroborated: [["api_error", [1, 2]]], uncertain: [["api_error", [1]], ["timeout", [2]]] },
    success: { corroborated: [], uncertain: [["timeout", [2]]] },
  };
  const cases = ["ASE", "SAE", "AES", "EAS", "SEA", "ESA"].flatMap(order => (["accepted", "rejected", "unknown"] as const)
    .flatMap(outcome => (["failure", "success"] as const).flatMap(ending => (["corroborated", "uncertain"] as const)
      .map(result => [order, outcome, ending, result] as const))));
  it.each(cases)("%s: %s reply, turn %s, steer %s", async (order, outcome, ending, result) => {
    const f = fixture(); f.root(); f.begin("T", [input(1)]);
    const call = f.reply(f.steer(2)); await flush();
    expect(f.undecided).toHaveLength(1);
    const error = ending === "failure" ? failed : undefined;
    for (const [index, step] of [...order].entries()) {
      if (step === "E") f.end(error);
      if (step === "S") f.settle(2, result);
      if (step === "A") { f.undecided[0]!.resolve(outcome); await call; }
      const done = order.slice(0, index + 1);
      if (done.includes("E") && done.includes("S")) {
        // The peer's next turn never waits for the acknowledgement.
        expect(f.tool.hasPendingSteerPeer("peer")).toBe(false);
        expect(f.tool.hasUnreconciledRootPeer("peer")).toBe(false);
        expect(f.tool.hasPendingRootConversation("X")).toBe(false);
      }
      if (done.length < 3) expect(f.notices()).toEqual([]);
    }
    await flush();
    expect(f.covered()).toEqual(outcome === "rejected" ? owed[ending][result] : []);
    f.end(error); f.settle(2, result); await flush();
    expect(f.covered()).toEqual(outcome === "rejected" ? owed[ending][result] : []);
    f.settled();
  });

  it.each(["settle", "abandon"])("an operator turn may send between the outcome and a final %s", async last => {
    const f = fixture(); f.root(); f.begin("T", [input(1)]); f.steer(2);
    const call = f.reply(); await flush(); f.end(failed);
    f.undecided[0]!.resolve("rejected"); await call;
    // Peer turns are blocked by the open steer; an operator turn is not.
    f.begin("operator", []); const other = f.reply({}, "operator"); await flush();
    f.undecided[1]!.resolve("accepted"); await other;
    if (last === "settle") f.settle(2, "corroborated");
    else f.deliver(f.tool.abandonSteerAttempt("T", 2, identity));
    await flush();
    expect(f.covered()).toEqual([["api_error", last === "settle" ? [1, 2] : [1]]]);
    f.settled();
  });

  it("holds only the conversation whose send is undecided", async () => {
    const f = fixture(); f.root(1, "T", "X"); f.root(2, "T", "Y"); f.begin("T", [input(1, "X"), input(2, "Y")]);
    f.steer(3, "Y"); const call = f.reply({}, "T", "X"); await flush();
    f.settle(3, "uncertain"); f.end(failed, ["X", "Y"]); await flush();
    expect(f.covered()).toEqual([["api_error", [2]], ["timeout", [3]]]);
    expect(f.tool.heldFailureCount).toBe(1);
    f.undecided[0]!.resolve("rejected"); await call; await flush();
    expect(f.covered().at(-1)).toEqual(["api_error", [1]]);
    f.settled();
  });
});

describe("which inputs a reply answers", () => {
  const outcomes = ["accepted", "rejected", "unknown"] as const;
  it.each(outcomes.flatMap(a => outcomes.flatMap(b => outcomes.map(c => [a, b, c] as const))))(
    "root reply %s, ticket replies %s and %s", async (...results) => {
      for (const mode of ["v1", "legacy"] as const) {
        const f = fixture({ noticeAttributionMode: () => mode }); f.root(); f.begin("T", [input(1)]);
        // A newer ticket retires an unused older one, so each is used in turn.
        for (const index of [0, 1, 2]) {
          const call = f.reply(index === 0 ? {} : f.steer(index + 1)); await flush();
          if (index > 0) f.settle(index + 1, "corroborated");
          if (index === 2) f.end(failed);
          f.undecided[index]!.resolve(results[index]!); await call;
        }
        await flush();
        const left = [...results.every(result => result === "rejected") ? [1] : [],
          ...results[1] === "rejected" ? [2] : [], ...results[2] === "rejected" ? [3] : []];
        expect(f.covered()).toEqual(left.length === 0 ? [] : [["api_error", mode === "v1" ? left : null]]);
        f.settled();
      }
    });

  it("one unscoped notice prefers the timeout when an uncertain steer is left", async () => {
    const f = fixture({ noticeAttributionMode: () => "legacy" }); f.root(); f.begin("T", [input(1)]); f.steer(2); f.steer(3);
    const call = f.reply(); await flush();
    f.settle(2, "corroborated"); f.settle(3, "uncertain"); f.end(failed);
    f.undecided[0]!.resolve("rejected"); await call; await flush();
    expect(f.covered()).toEqual([["timeout", null]]);
  });

  it("a reply that was still in flight answers input the same turn took meanwhile, never another turn's", async () => {
    const f = fixture(); f.root(); f.begin("T", [input(1)]);
    const call = f.reply(); await flush();
    expect(f.tool.transferPendingInjection(input(2), "T", null)).toBe(true);
    f.end(failed); f.root(3, "next");
    f.undecided[0]!.resolve("accepted"); await call; await flush();
    expect(f.notices()).toEqual([]);
    f.end(failed, ["X"], "next"); await flush();
    expect(f.notices()).toHaveLength(1); f.settled();
  });
});

describe("a send that throws", () => {
  it.each([["rejects", true], ["rejects", false], ["throws", true], ["throws", false]] as const)(
    "after the push %s is an unknown outcome (turn already ended: %s)", async (how, ended) => {
      let fail!: (error: Error) => void; const pushed: Envelope[] = [];
      const f = fixture({ basis: false, sendInterAgent: envelope => {
        pushed.push(envelope);
        if (envelope.payload.error) return Promise.resolve({ kind: "accepted", stamp: null });
        if (how === "throws") { if (ended) f.end(failed); throw new Error("after push"); }
        return new Promise((_, reject) => { fail = reject; });
      } });
      f.root(); const call = f.reply(); const outcome = expect(call).rejects.toThrow("after push"); await flush();
      if (ended && how === "rejects") f.end(failed);
      if (how === "rejects") fail(new Error("after push"));
      await outcome; if (!ended) f.end(failed);
      await flush();
      expect(pushed).toHaveLength(1); f.settled();
      expect(f.diagnostics).toContainEqual({ event: "internal_notice_dropped", conversation_id: "X", reason: "reply_outcome_unknown" });
    });

  it.each([true, false])("before the push leaves the obligation (turn already ended: %s)", async ended => {
    let fail!: (error: Error) => void, mode: "v1" | "pending" = "pending";
    const f = fixture({ replyBasisMode: () => mode, waitReplyBasisMode: () => new Promise((_, reject) => { fail = reject; }) });
    f.root(); f.begin("T", [input(1)]);
    const outcome = expect(f.reply()).rejects.toThrow("before push"); await flush();
    mode = "v1"; if (ended) f.end(failed);
    expect(f.notices()).toEqual([]);
    fail(new Error("before push")); await outcome; if (!ended) f.end(failed);
    await flush(); expect(f.notices()).toHaveLength(1); f.settled();
    const next = f.reply({}, "next"); expect((await next).isError).toBe(true);
  });
});

describe("numbering and order of a notice settled by the send", () => {
  it("counts a send that still waits for the conversation lock", async () => {
    const f = fixture({ basis: false }); f.root();
    const first = f.reply(), second = f.reply(); await flush(); f.end(failed);
    f.undecided[0]!.resolve("rejected"); await first; await flush();
    expect(f.notices()).toEqual([]);
    f.undecided[1]!.resolve("accepted"); await second; await flush();
    expect(f.notices()).toEqual([]); f.settled();
  });

  it("pushes the notice before the next turn's queued reply, with a smaller number", async () => {
    const f = fixture(); f.root(); f.begin("T", [input(1)]);
    const first = f.reply(); await flush(); f.end(failed);
    f.root(3, "next"); f.begin("next", [input(3)]); const second = f.reply({}, "next"); await flush();
    f.undecided[0]!.resolve("rejected"); await first; await flush();
    expect(f.pushed.map(payload => [payload.error?.code ?? "reply", payload.turn_number])).toEqual([["reply", 2], ["api_error", 4], ["reply", 5]]);
    f.undecided[1]!.resolve("accepted"); await second; f.settled();
  });

  it.each(["v1", "closed", "pending"] as const)("negotiation ending as %s decides the notice, numbered afterwards", async waited => {
    let mode: "v1" | "pending" = "v1", release!: (mode: "v1" | "closed" | "pending") => void;
    const f = fixture({ replyBasisMode: () => mode, waitReplyBasisMode: () => new Promise(resolve => { release = resolve; }) });
    f.root(); f.begin("T", [input(1)]); const call = f.reply(); await flush(); f.end(failed);
    mode = "pending"; f.undecided[0]!.resolve("rejected"); await flush();
    f.tool.observeInbound("X", 7);
    if (waited === "v1") mode = "v1";
    release(waited); await call; await flush();
    expect(f.notices().map(payload => payload.turn_number)).toEqual(waited === "v1" ? [8] : []);
    if (waited !== "v1") expect(f.diagnostics).toContainEqual(expect.objectContaining({ event: "internal_notice_rejected", reason: `reply_basis_${waited}` }));
    f.settled();
  });

  it.each(["conversation_closed", "conversation_untracked"])("drops the notice with a diagnostic: %s", async reason => {
    const f = fixture(reason === "conversation_untracked" ? { maxTracks: 1 } : {}); f.root(); f.begin("T", [input(1)]);
    const call = f.reply(); await flush(); f.end(failed);
    if (reason === "conversation_untracked") { await new Promise(resolve => setTimeout(resolve, 5)); for (const cid of ["other", "another"]) f.tool.observeInbound(cid, 1); }
    else {
      const closing = input(0); closing.agent_id = "server";
      (closing.payload as unknown as InterAgentMessagePayload).meta.done = true;
      await f.tool.receiveInbound(closing);
    }
    f.undecided[0]!.resolve("rejected"); await call; await flush();
    expect(f.notices()).toEqual([]); f.settled();
    expect(f.diagnostics).toContainEqual({ event: "internal_notice_dropped", conversation_id: "X", reason });
  });

  it("pushes every slice once, although the first dispatch and every diagnostic throw", async () => {
    const pushed: InterAgentMessagePayload[] = []; let decide!: () => void;
    const f = fixture({ onReplyDiagnostic: event => { if (String(event.event).startsWith("internal_notice")) throw new Error("diagnostic"); },
      sendInterAgent: envelope => {
        const payload = envelope.payload as unknown as InterAgentMessagePayload;
        pushed.push(payload);
        if (!payload.error) return new Promise(resolve => { decide = () => resolve({ kind: "rejected", reason: "refused" }); });
        if (pushed.filter(entry => entry.error).length === 1) throw new Error("dispatch");
        return Promise.resolve({ kind: "accepted", stamp: null });
      } });
    f.root(); f.begin("T", [input(1)]); for (let seq = 2; seq <= 18; seq += 1) f.steer(seq);
    const call = f.reply(); await flush();
    for (let seq = 2; seq <= 18; seq += 1) f.settle(seq, "corroborated");
    f.end(failed); decide(); await call; await flush();
    const notices = pushed.filter(payload => payload.error);
    expect(notices.flatMap(payload => payload.error!.affected_deliveries!.map(entry => entry.delivery_seq)))
      .toEqual(Array.from({ length: 18 }, (_, index) => index + 1));
    expect(notices.map(payload => payload.turn_number)).toEqual([2, 3]); f.settled();
    f.begin("next", []); const next = f.reply({}, "next"); await vi.waitFor(() => expect(pushed.at(-1)!.error).toBeUndefined());
    decide(); await next;
  });
});
