import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InterAgentTool, type InterAgentToolOptions } from "../src/inter_agent.js";
import { ToolHost } from "../src/toolhost.js";
import type { Envelope } from "../src/types.js";

// issue #1838: a reply that a wait took is acknowledged once its tool result is
// handed over. Otherwise it goes back once, as ordinary input.

type Acceptance = { kind: "accepted"; stamp: null } | { kind: "rejected"; reason: string };
const ACCEPTED: Acceptance = { kind: "accepted", stamp: null };
const PERSONA = { id: "p", name: "P", sprite_set: "p" };
const settle = () => new Promise((resolve) => setTimeout(resolve, 40));
const until = (check: () => void) => vi.waitFor(check, { timeout: 5_000 });
const hosts: ToolHost[] = [];
afterEach(() => { for (const host of hosts.splice(0)) host.close(); });

/** The real tool on the real HTTP path. `held` leaves each acceptance to the
 *  test; `origin` and `answer` delay a call before its send and after its handler. */
async function rig(basis: "v1" | undefined, opts: {
  held?: boolean; origin?: Promise<void>; answer?: Promise<void>;
} & Pick<InterAgentToolOptions, "claimRecovery"> = {}) {
  const returned: Envelope[] = [];
  const handed: Envelope[] = [];
  const sends: { accept: (value: Acceptance) => void }[] = [];
  const tool = new InterAgentTool({
    config: { agent_id: "self", persona: PERSONA, display_name: "P", server_url: "ws://localhost" },
    getState: () => "tool_running",
    requireLiveToolSignal: true,
    send: () => {},
    sendInterAgent: () => new Promise((accept) => {
      sends.push({ accept });
      if (!opts.held) accept(ACCEPTED);
    }),
    returnInput: (envelope) => returned.push(envelope),
    onInputHandoff: (envelopes) => handed.push(...envelopes),
    ...(basis ? { replyBasisMode: () => basis } : {}),
    ...(opts.claimRecovery ? { claimRecovery: opts.claimRecovery } : {}),
  });
  if (basis) tool.beginReplyInput("T");
  const descriptors = tool.descriptors().map((d) => ({ ...d,
    handler: async (...args: Parameters<typeof d.handler>) => {
      const result = await d.handler(...args);
      await opts.answer;
      return result;
    } }));
  const slow = { name: "slow", description: "", inputSchema: { type: "object" },
    handler: async () => { await opts.answer; return { content: [{ type: "text" as const, text: "slow" }] }; } };
  const host = await ToolHost.listen([...descriptors, slow], {
    resolveOrigin: async () => { await opts.origin; return basis ? { token: "T" } : undefined; },
  });
  hosts.push(host);
  const entry = host.mcpServer();
  const post = (body: unknown) => {
    const cut = new AbortController();
    const done = fetch(entry.url, { method: "POST", signal: cut.signal, body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        Authorization: entry.headers[0]!.value } })
      .then((answer) => answer.text(), () => "cut");
    return { done, cut: () => cut.abort() };
  };
  const call = (id: number, name: string, args = {}) =>
    post({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  return {
    returned, handed, sends, host,
    slow: (id: number) => call(id, "slow"),
    ask: (id: number, cid: string) => call(id, "send_to_agent", { to: "peer", conversation_id: cid,
      kind: "query", body: "ask", wait_for_response: true, timeout_ms: 60_000 }),
    cancel: (requestId: unknown, over = {}) => post({ jsonrpc: "2.0",
      method: "notifications/cancelled", params: { requestId }, ...over }).done,
    reply: (cid: string) => tool.receiveInbound({
      version: "0", agent_id: "peer", persona: PERSONA, display_name: "P",
      ts: "2026-12-22T00:00:00Z", type: "inter_agent_message", state: "idle",
      payload: { to: "self", conversation_id: cid, turn_number: 2, kind: "response",
        body: `reply ${cid}`, meta: { done: false, propose_next: "" },
        owner: { kind: "user", id: "operator" } }, ext: {},
    } as Envelope),
  };
}
const gate = () => {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { open, wait };
};
type Rig = Awaited<ReturnType<typeof rig>>;
const counts = (r: Rig) => ({ returned: r.returned.length, handed: r.handed.length });
const sent = (r: Rig, n = 1) => until(() => expect(r.sends).toHaveLength(n));

describe.each([undefined, "v1"] as const)("reply basis %s", (basis) => {
  /** A call whose wait took the reply before the send was accepted. */
  async function taken() {
    const r = await rig(basis, { held: true });
    const call = r.ask(5, "a");
    await sent(r);
    expect(await r.reply("a")).toMatchObject({ consumed: true, deferAck: true });
    await settle();
    expect(counts(r)).toEqual({ returned: 0, handed: 0 });
    return { r, call, accept: r.sends[0]!.accept };
  }

  it.each<[string, (t: Awaited<ReturnType<typeof taken>>) => unknown, Acceptance, string]>([
    ["request is cut", (t) => t.call.cut(), ACCEPTED, "cut"],
    ["send is rejected", () => {}, { kind: "rejected", reason: "delivery_backlog" }, "delivery_backlog"],
    ["call is cancelled but its request stays open", (t) => t.r.cancel(5), ACCEPTED, "reply_withheld"],
  ])("returns it when the %s", async (_name, act, acceptance, answer) => {
    const t = await taken();
    await act(t);
    await settle();
    t.accept(acceptance);
    expect(await t.call.done).toContain(answer);
    await until(() => expect(counts(t.r)).toEqual({ returned: 1, handed: 0 }));
  });

  it.each([true, false])("acts at the handover, not at the reply (request cut: %s)", async (cut) => {
    const answer = gate();
    const r = await rig(basis, { answer: answer.wait });
    const call = r.ask(5, "a");
    await sent(r);
    await settle();
    await r.reply("a");
    await settle();
    expect(counts(r)).toEqual({ returned: 0, handed: 0 });
    if (cut) call.cut();
    await settle();
    answer.open();
    expect(await call.done).toContain(cut ? "cut" : "reply a");
    await until(() => expect(counts(r)).toEqual({ returned: cut ? 1 : 0, handed: cut ? 0 : 1 }));
  });

  it("ends the wait only for a valid cancellation", async () => {
    const r = await rig(basis);
    const first = r.ask(5, "a");
    await sent(r);
    const invalid = [{ jsonrpc: "1.0" }, { jsonrpc: undefined }, { id: 9 }, { params: undefined },
      { params: {} }, { params: { requestId: "5" } }, { params: { requestId: 5, reason: 7 } }];
    for (const over of invalid) await r.cancel(5, over);
    await settle();
    expect((await r.reply("a")).consumed).toBe(true);
    expect(await first.done).toContain("reply a");
    // Ids repeat: a late cancellation of the first call would do the same.
    const second = r.ask(5, "b");
    await sent(r, 2);
    await settle();
    await r.cancel(5);
    expect(await second.done).toContain("reply_withheld");
    expect(await r.reply("b")).toMatchObject({ consumed: false, inject: true });
  });

  it("ends no wait when the id names two calls", async () => {
    const answer = gate();
    const r = await rig(basis, { answer: answer.wait });
    const calls = [r.ask(5, "a"), r.ask(5, "b"), r.ask(6, "c"), r.slow(6)];
    await until(() => expect(r.host.stats().calls).toBe(4));
    await sent(r, 3);
    await r.cancel(5);
    await r.cancel(6);
    await settle();
    for (const cid of ["a", "b", "c"]) expect((await r.reply(cid)).consumed).toBe(true);
    answer.open();
    const texts = await Promise.all(calls.map((c) => c.done));
    for (const [i, part] of ["reply a", "reply b", "reply c", "slow"].entries())
      expect(texts[i]).toContain(part);
    expect(counts(r)).toEqual({ returned: 0, handed: 3 });
  });

  it("does not stop a send that was not pushed yet, nor another tool", async () => {
    const origin = gate();
    const r = await rig(basis, { origin: origin.wait });
    const calls = [r.ask(5, "a"), r.slow(6)];
    await until(() => expect(r.host.stats().calls).toBe(2));
    await r.cancel(5);
    await r.cancel(6);
    origin.open();
    expect(await calls[0]!.done).toContain("reply_withheld");
    expect(await calls[1]!.done).toContain("slow");
    expect(r.sends).toHaveLength(1);
    expect(await r.reply("a")).toMatchObject({ consumed: false, inject: true });
  });
});

it("returns the reply before the recovery of a stale basis looks for it", async () => {
  const seen: number[] = [];
  const r: Rig = await rig("v1", { held: true,
    claimRecovery: () => { seen.push(r.returned.length); return undefined; } });
  const call = r.ask(5, "a");
  await sent(r);
  await r.reply("a");
  r.sends[0]!.accept({ kind: "rejected", reason: "stale_reply_basis" });
  await call.done;
  expect(seen).toEqual([1]);
});
