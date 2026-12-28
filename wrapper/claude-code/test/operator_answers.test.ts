import "../../../scripts/test/fixtures/test-isolation.mjs";
import { OperatorAnswers } from "@kaoiro/agent-common";
import { DeliveryPolicyController } from "@kaoiro/wrapper-core";
import { expect, it, onTestFinished, vi } from "vitest";
import { setImmediate as tick } from "node:timers/promises";
import type { Query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { AgentHost, type AgentHostOptions } from "../src/host.js";

const id = (n: number) => "ed9db22f-1413-43ad-b11d-fb9ed8c5a11" + n;
const msg = (value: unknown) => value as SDKMessage;
const init = msg({ type: "system", subtype: "init", session_id: "s" });
const result = (n: number, extra = {}) => msg({
  type: "result", subtype: "success", is_error: false, session_id: "s",
  uuid: "u" + n, result: "ok", result_index: n, ...extra,
});

function rig(count: number, opts: Partial<AgentHostOptions> = {}) {
  const order: string[] = [], accepted: unknown[] = [], logs: unknown[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const policy = new DeliveryPolicyController();
  policy.acceptJoin({}, policy.beginJoin());
  let claims = 0;
  const slot = new OperatorAnswers({
    operatorQuestionsAvailable: () => true,
    requestOperatorQuestion: async (action, args) => {
      if (action === "accepted") {
        accepted.push(args?.question_id);
        return { ok: true, value: {} };
      }
      const n = ++claims;
      await held;
      const question = n > count ? null : {
        id: id(n), state: "answered", delivery: "handed_over",
        content: { decision: "Which?" },
        answer: { option: null, comment: "A" + n },
      };
      return { ok: true, value: { question } };
    },
  }, () => host.wakeForAnswer(), () => false);
  const host = new AgentHost({
    agent_id: "t", persona: { id: "p", name: "P", sprite_set: "p" },
    display_name: "P", server_url: "ws://localhost:4000/wrapper",
  }, {
    onState: () => {}, deliveryPolicy: policy, answerSlot: slot,
    enqueueInjection: task => task(),
    onLog: e => { if (e.payload.kind === "user") logs.push(e.payload.text); },
    queryFn: ({ prompt, options }) => {
      if (typeof prompt === "string" || !options) throw Error("expected stream");
      const input = prompt[Symbol.asyncIterator]();
      const hook = (key: string, text: string) =>
        options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!({
          hook_event_name: "UserPromptSubmit", session_id: "s",
          prompt_id: key, prompt: text,
        } as never, undefined, { signal: new AbortController().signal });
      return Object.assign((async function* () {
        yield init;
        let n = 0;
        for (;;) {
          const step = await input.next();
          if (step.done) return;
          const text = step.value.message.content as string;
          const label = text.startsWith("[kaoiro] Compaction") ? "resume"
            : text.split("\n").at(-1)!;
          order.push(label);
          if (label === "resume") {
            const next = input.next();
            await tick();
            order.push("pending:" + claims);
            await hook("resume", text);
            yield result(n++);
            const answer = (await next).value!.message.content as string;
            order.push(answer.split("\n").at(-1)!);
            await hook("next", answer);
          } else {
            if (label === "A1") order.push("before:" + accepted.length);
            if (label !== "A2") await hook("p" + n, text);
          }
          if (text === "hold") {
            await held;
            await tick();
          }
          if (text === "compact") {
            slot.notice();
            yield msg({ type: "system", subtype: "compact_boundary",
              session_id: "s", compact_metadata: { trigger: "manual", pre_tokens: 5 } });
          }
          if (text === "task") yield msg({ type: "system", subtype: "task_started",
            session_id: "s", task_id: "task", task_type: "local_bash", is_backgrounded: true });
          yield result(n++);
          if (text === "own" || text === "task") {
            if (text === "own") await hook("F", "own turn");
            else yield msg({ type: "system", subtype: "task_notification",
              session_id: "s", task_id: "task", tool_use_id: "t",
              status: "completed", output_file: "/tmp/task", summary: "done" });
            const next = input.next();
            slot.notice();
            await tick();
            order.push("busy:" + claims);
            yield result(n++, text === "task" ? { origin: { kind: "task-notification" } } : {});
            const answer = (await next).value!.message.content as string;
            order.push(answer.split("\n").at(-1)!);
            await hook("next", answer);
            yield result(n++);
          }
        }
      })(), { interrupt: async () => {} }) as unknown as Query;
    }, ...opts,
  });
  onTestFinished(() => { host.close(); release(); });
  const peer = (t: string) => host.send(t, undefined, ["c"], undefined, { source: "peer" });
  return { slot, host, order, peer, accepted, logs, release, claims: () => claims };
}

it("gives queued instructions priority, alternates peers and reports only admitted answers", async () => {
  const r = rig(2, { phase2RootScheduling: () => true });
  await r.peer("P1");
  await r.host.send("OP", undefined, [], undefined, { source: "operator" });
  await r.peer("P2");
  r.slot.notice();
  r.release();
  const run = r.host.run();
  await vi.waitFor(() => expect(r.claims()).toBe(3));
  expect(r.order).toEqual(["OP", "A1", "before:0", "P1", "A2", "P2"]);
  expect(r.accepted).toEqual([id(1)]);
  expect(r.logs).toEqual([expect.stringContaining(id(1)), expect.stringContaining(id(2))]);
  r.host.close();
  await run;
});

it("hands over a counter-question like an answer and reports its revision", async () => {
  const reports: unknown[] = [];
  const row = { id: id(1), state: "open", revision: 1, content: { decision: "Which?" },
    exchanges: [{ text: "A1", delivery: "handed_over", reply: null }] };
  const rows = [row];
  const slot = new OperatorAnswers({
    operatorQuestionsAvailable: () => true,
    requestOperatorQuestion: async (action, args) => {
      if (action === "accepted") reports.push(args);
      return { ok: true, value: { question: rows.shift() ?? null } };
    },
  }, () => r.host.wakeForAnswer(), () => false);
  const r = rig(0, { answerSlot: slot });
  slot.notice();
  const run = r.host.run("start");
  await vi.waitFor(() => expect(reports).toEqual([{ question_id: id(1), revision: 1 }]));
  expect(r.order.filter(label => label === "A1")).toHaveLength(1);
  expect(r.logs).toEqual([expect.stringMatching(/^\[Operator's question back.*\n[^]*Operator asks:\nA1$/)]);
  r.host.close();
  await run;
});

it.each(["compact", "own", "task"])("defers the claim across %s", async kind => {
  const r = rig(1);
  if (kind === "compact") r.host.reserveResume("note");
  r.release();
  const run = r.host.run(kind);
  await vi.waitFor(() => expect(r.accepted).toEqual([id(1)]));
  expect(r.order).toEqual(kind === "compact"
    ? ["compact", "resume", "pending:0", "A1"] : [kind, "busy:0", "A1"]);
  r.host.close();
  await run;
});

it.each([true, false])("closes a blocked claim immediately (defer %s)", async defer => {
  const r = rig(1, { deferQueryUntilFirstInput: defer });
  const run = r.host.run();
  await tick();
  r.slot.notice();
  await vi.waitFor(() => expect(r.claims()).toBe(1));
  r.host.close();
  await run;
  r.release();
  await tick();
  expect([r.order, r.accepted, r.logs]).toEqual([[], [], []]);
});

it("keeps the first input through an interrupt during a claim", async () => {
  const r = rig(1, { deferQueryUntilFirstInput: true });
  r.slot.notice();
  const run = r.host.run();
  await vi.waitFor(() => expect(r.claims()).toBe(1));
  await r.host.send("OP");
  await r.host.interrupt();
  r.release();
  await vi.waitFor(() => expect(r.order).toEqual(["A1", "before:0", "OP"]));
  expect(r.accepted).toEqual([id(1)]);
  r.host.close();
  await run;
});

it("releases a peer after ten seconds and queues the late answer once", async () => {
  const r = rig(1);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await r.peer("P");
    r.slot.notice();
    const run = r.host.run();
    await tick();
    expect(r.claims()).toBe(1);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(r.order).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.order).toEqual(["P"]);
    r.slot.notice();
    await tick();
    expect(r.claims()).toBe(1);
    r.release();
    await tick();
    expect(r.order).toEqual(["P", "A1", "before:0"]);
    expect(r.accepted).toEqual([id(1)]);
    expect(r.claims()).toBe(2);
    r.host.close();
    await run;
  } finally { vi.useRealTimers(); }
});

it.each(["watchdog", "stream"])("closes the slot at %s stop", async mode => {
  const r = rig(0, {
    queryFn: () => (async function* () { yield init; })() as unknown as Query,
  });
  if (mode === "watchdog") {
    expect(r.host.failStopForWatchdogAttributionUnknown()).toBe(true);
  } else {
    await r.host.run("start");
  }
  r.slot.notice();
  expect(r.slot.wanted()).toBe(false);
});

it.each([1, 1000])("appends a late answer only with room behind %i peers", async size => {
  const r = rig(1);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await r.peer("hold");
    r.slot.notice();
    const run = r.host.run();
    await tick();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(r.order).toEqual(["hold"]);
    for (let i = 0; i < size; i++) await r.peer("peer");
    r.release();
    await tick();
    expect(r.logs).toHaveLength(size === 1 ? 1 : 0);
    if (size === 1) {
      await tick();
      expect(r.order).toEqual(["hold", "peer", "A1", "before:0"]);
    }
    r.host.close();
    await run;
  } finally { vi.useRealTimers(); }
});
