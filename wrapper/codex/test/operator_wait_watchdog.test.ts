import "../../../scripts/test/fixtures/test-isolation.mjs";
// issue #2265: the turn watchdog does not count the time in which the turn
// waits for the operator. Only the app-server child, the Phoenix peer and the
// clock of the watchdog are simulated.

import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cliAppFixture } from "./fixtures/cli_app_server.js";

const LIMIT = 1_800_000;
const MODEL = 300_000;
const DEADLINE = 77_777;
type Fixture = Awaited<ReturnType<typeof cliAppFixture>>;
type Options = NonNullable<Parameters<typeof cliAppFixture>[3]>;

let f: Fixture;
let codex: { write: (frame: string) => unknown };
const questions: Array<Promise<unknown>> = [];
afterEach(async () => {
  await f.close();
  await Promise.allSettled(questions.splice(0));
  vi.restoreAllMocks();
});

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await setImmediate();
};
const requested = { sandbox: "workspace-write", network_access: false, approval: "on-request" };
const id = (type: string, n: number): string =>
  (f.envelopes(type)[n - 1]!.payload as { request_id: string }).request_id;

async function turn(options: Options = {}): Promise<void> {
  f = await cliAppFixture(true, "app-server", "legacy", {
    approvalAxis: true, inactivityMs: LIMIT, ...options,
  });
  f.wire.push("permission_sync", { version: "0", next: { revision: 1, requested },
    control: { revision: 1, requested, status: "pending", constraints: { approval: "never", enforcement: "os" } } });
  await f.inbound(1, "first");
  await vi.waitFor(() => expect(f.turns()).toHaveLength(1));
}
function item(method: "started" | "completed", id: string, type: string): void {
  f.send({ method: `item/${method}`, params: { threadId: "thread", turnId: "turn-1",
    item: { id, type, ...(type === "commandExecution" ? { command: "touch x", status: "inProgress" } : {}) } } });
}
async function approval(n = 1): Promise<void> {
  f.send({ id: 40 + n, method: "item/commandExecution/requestApproval", params: {
    threadId: "thread", turnId: "turn-1", itemId: `exec-${n}`, startedAtMs: 1, kind: "command", command: "touch x", cwd: "/w",
  } });
  await vi.waitFor(() => expect(f.envelopes("permission_request")).toHaveLength(n));
  await settle();
}
async function question(): Promise<void> {
  const asked = f.tool("ask_user_question", { questions: [{
    question: "Choose", header: "Choice", multiSelect: false,
    options: [{ label: "A", description: "A" }, { label: "B", description: "B" }],
  }] }, socket => { codex = socket; });
  questions.push(asked);
  void asked.catch(() => {});
  await vi.waitFor(() => expect(f.envelopes("question_request")).toHaveLength(1));
  await settle();
}
const decide = (allow: boolean, n = 1) => f.permissionDecision(id("permission_request", n), allow);
const ext = () => f.envelopes("state_change").at(-1)?.ext as
  Record<string, { request_id: string } | undefined> | undefined;
const reply = (answer: object) => f.wire.push("question_response", { request_id: id("question_request", 1), ...answer });
const closed = () => vi.waitFor(() => {
  expect(ext()?.pending_permission).toBeUndefined();
  expect(ext()?.pending_question).toBeUndefined();
});

/** From the end of the last wait on, exactly one full limit. */
async function expectFreshCount(limit: number): Promise<void> {
  expect(f.clock.nextDelay).toBe(limit);
  f.clock.advance(limit - 1);
  expect(f.interrupts()).toHaveLength(0);
  f.clock.advance(1);
  await vi.waitFor(() => expect(f.interrupts()).toHaveLength(1));
}

describe("an open wait of the turn", () => {
  it.each<[string, () => Promise<void>, () => void]>([
    ["an accept", approval, () => decide(true)],
    ["a decline", approval, () => decide(false)],
    ["an answer", question, () => reply({ answers: { Choose: "A" } })],
    ["a cancelled question", question, () => reply({ cancelled: true })],
    ["the end of its call in Codex", question, () => codex.write('{"id":1,"method":"cancel"}\n')],
    ["a resolution by the app-server", approval,
      () => f.send({ method: "serverRequest/resolved", params: { threadId: "thread", requestId: 41 } })],
  ])("holds the limit off until %s, then a full limit counts", async (_name, open, end) => {
    for (const [tool, limit] of [[false, MODEL], [true, LIMIT]] as const) {
      await turn();
      // With its tool still open the limit stays the same, so only the
      // report of the end can start the count anew.
      if (tool) item("started", "exec-1", "commandExecution");
      await open();
      f.clock.advance(7 * LIMIT + 11);
      await settle();
      expect(f.interrupts()).toHaveLength(0);
      expect(f.host.hasOpenWait("another turn")).toBe(false);
      end();
      await closed();
      await expectFreshCount(limit);
      if (!tool) await f.close();
    }
  });

  it("holds the limit off until permission_timeout_ms", async () => {
    let expire: (() => void) | undefined;
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
      if (ms !== DEADLINE) return real(run, ms);
      expire = run;
      return real(() => {}, 0);
    }) as typeof setTimeout);
    await turn({ permissionTimeoutMs: DEADLINE });
    await approval();
    f.clock.advance(3 * LIMIT + 11);
    await settle();
    expect(f.interrupts()).toHaveLength(0);
    expect(ext()?.pending_permission).toBeDefined();
    expire!();
    await closed();
    await expectFreshCount(MODEL);
  });

  it("holds the limit off until the last of two ends", async () => {
    await turn();
    await approval(1);
    await approval(2);
    decide(true, 2);
    await vi.waitFor(() => expect(ext()?.pending_permission?.request_id).toBe(id("permission_request", 1)));
    f.clock.advance(4 * LIMIT + 3);
    await settle();
    expect(f.interrupts()).toHaveLength(0);
    decide(true, 1);
    await closed();
    await expectFreshCount(MODEL);
  });

  it.each(["approval", "question"])("holds the limit off while the other one is open after the %s", async first => {
    await turn();
    await approval();
    await question();
    const ends = [() => decide(true), () => reply({ answers: { Choose: "A" } })];
    if (first === "question") ends.reverse();
    ends[0]!();
    await vi.waitFor(() => expect(ext()?.[first === "question" ? "pending_question" : "pending_permission"]).toBeUndefined());
    f.clock.advance(4 * LIMIT + 3);
    await settle();
    expect(f.interrupts()).toHaveLength(0);
    ends[1]!();
    await closed();
    await expectFreshCount(MODEL);
  });

  it("leaves no timer after the end of the turn and nothing for the next one", async () => {
    await turn();
    await approval();
    f.clock.advance(2 * LIMIT);
    f.wire.push("set_permission", { version: "0", revision: 2, ...requested });
    await f.drain();
    f.terminal();
    await vi.waitFor(() => expect(f.envelopes("result")).toHaveLength(1));
    await closed();
    expect(f.clock.nextDelay).toBeUndefined();
    await f.inbound(2, "next");
    await vi.waitFor(() => expect(f.clock.nextDelay).toBe(MODEL));
    await expectFreshCount(MODEL);
  });

  it("ends with an interrupt request, so an app-server that hangs is noticed", async () => {
    await turn();
    await approval();
    f.clock.advance(2 * LIMIT);
    void f.host.interrupt().catch(() => {});
    await closed();
    expect(f.interrupts()).toHaveLength(1);
    f.clock.advance(MODEL - 1);
    await settle();
    expect(f.interrupts()).toHaveLength(1);
    expect(f.clock.nextDelay).toBe(1);
  });
});

it("the response to turn/start alone does not start the count anew", async () => {
  await turn({ inactivityMs: 60_000, modelWaitMs: 60_000, turnStart: () => "hold" });
  await vi.waitFor(() => expect(f.clock.nextDelay).toBe(60_000));
  f.clock.advance(10_000);
  // Not acknowledgeStart(): its turn/started is output, which counts anew.
  f.send({ id: f.turns()[0]!.id, result: { turn: { id: "turn-1" } } });
  await settle();
  await f.drain();
  expect(f.clock.nextDelay).toBe(50_000);
});
