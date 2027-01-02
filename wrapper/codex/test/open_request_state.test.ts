import "../../../scripts/test/fixtures/test-isolation.mjs";
// issue #2283: while a request to the operator is open, the published state is
// the waiting one, whatever the app-server sends. The CLI, host and brokers are
// the product's; only the app-server child, the Phoenix peer and time are not.

import { expect, it, vi } from "vitest";
import { cliAppFixture } from "./fixtures/cli_app_server.js";

type Fixture = Awaited<ReturnType<typeof cliAppFixture>>;
const turn = { threadId: "thread", turnId: "turn-1" };
const item = (method: string, id: string, type = "commandExecution") => ({
  method: `item/${method}`,
  params: { ...turn, item: {
    id, type, command: "touch x", status: method === "started" ? "inProgress" : "completed",
  } },
});
const question = { questions: [{ question: "q", header: "h", multiSelect: false,
  options: [{ label: "a", description: "a" }, { label: "b", description: "b" }] }] };
const requestIds = (f: Fixture, kind: string) =>
  f.envelopes(`${kind}_request`).map(e => (e.payload as { request_id: string }).request_id);

/** A the response to turn/start arrives, N its turn/started.
 * S1/E1 a command starts/ends, R the model reasons, P1/Q an approval or a
 * question opens, a1/aQ its answer, x1 the app-server withdraws it, i an
 * instruction arrives, T the turn ends. Words joined with & arrive at once. */
function act(f: Fixture, word: string): void {
  const n = word.slice(1);
  switch (word[0]) {
    case "A": return f.send({ id: f.turns().at(-1)!.id, result: { turn: { id: turn.turnId } } }) as never;
    case "N": return f.send({ method: "turn/started",
      params: { threadId: "thread", turn: { id: turn.turnId } } }) as never;
    case "S": return f.send(item("started", `exec-${n}`)) as never;
    case "E": return f.send(item("completed", `exec-${n}`)) as never;
    case "R": return f.send(item("started", "r", "reasoning")) as never;
    case "P": return f.send({ id: 40 + Number(n), method: "item/commandExecution/requestApproval",
      params: { ...turn, itemId: `exec-${n}`, startedAtMs: 1, kind: "command", command: "touch x", cwd: "/w" },
    }) as never;
    case "x": return f.send({ method: "serverRequest/resolved",
      params: { threadId: "thread", requestId: 40 + Number(n) } }) as never;
    case "Q": return void f.tool("ask_user_question", question).catch(() => {});
    case "i": return void f.host.send("more");
    case "T": return f.terminal(n === "!" ? "interrupted" : "completed", turn.turnId) as never;
    case "a": return n === "Q"
      ? f.wire.push("question_response", { request_id: requestIds(f, "question")[0], answers: { q: "a" } })
      : f.permissionDecision(requestIds(f, "permission")[Number(n) - 1]!, true);
  }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 30));

async function started(turnStart: () => "reply" | "hold" = () => "reply"): Promise<Fixture> {
  turn.turnId = "turn-1";
  const f = await cliAppFixture(true, "app-server", "legacy", { approvalAxis: true, turnStart });
  const requested = { sandbox: "workspace-write", network_access: false, approval: "on-request" };
  f.wire.push("permission_sync", { version: "0", next: { revision: 1, requested },
    control: { revision: 1, requested, status: "pending",
      constraints: { approval: "never", enforcement: "os" } } });
  await f.inbound(1, "first");
  await vi.waitFor(() => expect(f.turns()).toHaveLength(1));
  await settle();
  return f;
}
/** The first turn ends while an instruction is in the queue. That one starts the
 * second turn, of which nothing but the request has passed yet. */
async function startedFromQueue(): Promise<Fixture> {
  let starts = 0;
  const f = await started(() => ++starts === 2 ? "hold" : "reply");
  void f.host.send("queued");
  f.wire.push("set_permission", { version: "0", revision: 2,
    sandbox: "workspace-write", network_access: false, approval: "on-request" });
  await f.drain();
  await settle();
  act(f, "T");
  await vi.waitFor(() => expect(f.turns()).toHaveLength(2));
  turn.turnId = "turn-2";
  return f;
}
/** The published states with the request that `ext` shows, repeats left out. */
function published(f: Fixture, from: number): string[] {
  const seen = f.envelopes("state_change").slice(from).map(({ state, ext }) => {
    const open = ext as Record<string, { request_id: string } | undefined>;
    const approval = requestIds(f, "permission").indexOf(open.pending_permission?.request_id ?? "");
    return `${state}${approval < 0 ? "" : ` P${approval + 1}`}${open.pending_question ? " Q" : ""}`;
  });
  return seen.filter((state, index) => state !== seen[index - 1]);
}

it.each([
  ["no request (control)", "S1 E1", "tool_running > thinking"],
  ["the request after the start (control)", "S1 P1 a1",
    "tool_running > waiting_permission P1 > tool_running"],
  ["a request that overtakes the start", "S1&P1 a1", "waiting_permission P1 > tool_running"],
  ["a start after the request", "P1 S1 a1", "waiting_permission P1 > tool_running"],
  ["no event during the wait", "P1 a1", "waiting_permission P1 > tool_running"],
  ["the tool ends during the wait", "S2 P1 E2 a1",
    "tool_running > waiting_permission P1 > thinking"],
  ["another tool starts and ends", "P1 S2 E2 a1", "waiting_permission P1 > thinking"],
  ["the model goes on", "S1 P1 R a1", "tool_running > waiting_permission P1 > thinking"],
  ["the app-server withdraws the request", "P1 S2 E2 x1", "waiting_permission P1 > thinking"],
  ["a second approval after the turn went on", "P1 S2 E2 P2 a2 a1",
    "waiting_permission P1 > waiting_permission P2 > waiting_permission P1 > thinking"],
  ["two approvals, the last answered first", "S2 P1 P2 E2 a2 a1",
    "tool_running > waiting_permission P1 > waiting_permission P2 > waiting_permission P1 > thinking"],
  ["two approvals, the first answered first", "S2 P1 P2 E2 a1 a2",
    "tool_running > waiting_permission P1 > waiting_permission P2 > thinking"],
  ["a question", "S1 Q E1 aQ", "tool_running > waiting_question Q > thinking"],
  ["an approval, then a question", "S1 P1 Q E1 aQ a1",
    "tool_running > waiting_permission P1 > waiting_permission P1 Q > waiting_permission P1 > thinking"],
  ["a question, then an approval", "S1 Q P1 E1 a1 aQ",
    "tool_running > waiting_question Q > waiting_permission P1 Q > waiting_question Q > thinking"],
  ["instructions during the wait", "S1 P1 i E1 i a1",
    "tool_running > waiting_permission P1 > thinking"],
  ["the end of the turn, then a late answer", "P1 S1 T a1",
    "waiting_permission P1 > tool_running > done > waiting_input"],
  ["an interrupted turn, then a late answer", "P1 S1 T! a1",
    "waiting_permission P1 > tool_running > error > waiting_input"],
  ["from the queue, seen to start (control)", "A&N P1 i a1", "thinking > waiting_permission P1 > tool_running"],
  ["from the queue, an approval before any output", "A P1 i a1", "waiting_permission P1 > tool_running"],
  ["from the queue, an approval held until the response", "N&S1&P1&A i a1",
    "waiting_permission P1 > tool_running"],
  ["from the queue, a question before any output", "A Q i aQ", "waiting_question Q > tool_running"],
  ["from the queue, a question before the response", "Q N&S1&A i aQ", "waiting_question Q > tool_running"],
  ["from the queue, the end of the turn, then a late answer", "A P1 T a1",
    "waiting_permission P1 > tool_running > done > waiting_input"],
])("%s", async (name, steps, expected) => {
  const f = await (name.startsWith("from the queue") ? startedFromQueue() : started());
  try {
    const from = f.envelopes("state_change").length;
    for (const step of steps.split(" ")) {
      for (const word of step.split("&")) act(f, word);
      if (step[0] === "T") await vi.waitFor(() => expect(f.finalized).toHaveLength(f.turns().length));
      await settle();
    }
    expect(published(f, from).join(" > ")).toBe(expected);
  } finally { await f.close(); }
});

it("refuses an upload and an instruction in the published state", async () => {
  const f = await started();
  const refused = () => ["attach_rejected", "instruction_rejected"]
    .map(type => f.envelopes(type).at(-1)?.state);
  const refuse = async () => {
    f.host.attachOpen({ upload_id: `u${Math.random()}`, filename: "a.zip", mime: "application/zip", size: 1, chunks: 1 });
    await f.host.send("x", ["unknown"]);
    await settle();
  };
  try {
    for (const word of ["P1", "S1"]) { act(f, word); await settle(); }
    await refuse();
    expect(refused()).toEqual(["waiting_permission", "waiting_permission"]);
    act(f, "a1");
    await settle();
    await refuse();
    expect(refused()).toEqual(["tool_running", "tool_running"]);
  } finally { await f.close(); }
});
