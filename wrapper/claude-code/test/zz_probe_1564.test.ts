// SCRATCH PROBE (issue 1564 design). Untracked; deleted after measurement.
import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import type { Query, SDKMessage, SDKUserMessage, Options } from "@anthropic-ai/claude-agent-sdk";
import { AgentHost } from "../src/host.js";
import type { AgentHostOptions } from "../src/host.js";
import type { WrapperConfig } from "@kaoiro/agent-common";

const config: WrapperConfig = {
  agent_id: "probe.agent",
  persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P",
  server_url: "ws://localhost:4000/wrapper",
};
let idx = 0;
const msg = (shape: unknown): SDKMessage => shape as SDKMessage;
const assistant = (text: string): SDKMessage =>
  msg({ type: "assistant", session_id: "s", parent_tool_use_id: null, message: { content: [{ type: "text", text }] } });
const result = (extra: Record<string, unknown> = {}): SDKMessage =>
  msg({ type: "result", session_id: "s", result_index: idx++, subtype: "success", ...extra });
const init = (): SDKMessage => msg({ type: "system", subtype: "init", session_id: "s" });
type QueryFn = NonNullable<AgentHostOptions["queryFn"]>;
type QueryArgs = { prompt: AsyncIterable<SDKUserMessage>; options: Options };
const asQuery = (gen: AsyncGenerator<SDKMessage, void>): Query =>
  Object.assign(gen, { interrupt: async () => {} }) as unknown as Query;
const makeQueryFn = (fn: (a: QueryArgs) => Query): QueryFn => fn as unknown as QueryFn;
function deferred<T = void>() {
  let resolve!: (v: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}
const tick = () => new Promise<void>((r) => setTimeout(r, 20));

describe("probe 1564", () => {
  it("P1: root yielded, late task-notification result, init, API held, first frame", async () => {
    const states: string[] = [];
    const gate = deferred();
    const queryFn = makeQueryFn(({ prompt }) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        const input = prompt[Symbol.asyncIterator]();
        expect((await input.next()).done).toBe(false); // root yielded
        yield result({ result: "late", origin: { kind: "task-notification" } });
        yield init();
        await gate.promise; // API call pending: no frame
        states.push("--released--");
        yield assistant("hi");
        yield result({ result: "ok" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, { onState: (e) => states.push(e.state), queryFn, now: () => "T" });
    const running = host.run();
    await host.send("peer input");
    await tick();
    states.push("--held--");
    gate.resolve();
    await running;
    host.close();
    console.log("P1", JSON.stringify(states));
    expect(true).toBe(true);
  });

  it("P2: root queued behind a notification candidate, late result before yield, init, held", async () => {
    const states: string[] = [];
    const gate = deferred();
    const candidateReady = deferred();
    const secondQueued = deferred();
    const queryFn = makeQueryFn(({ prompt }) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        const input = prompt[Symbol.asyncIterator]();
        expect((await input.next()).done).toBe(false); // first root
        yield msg({ type: "system", subtype: "task_started", session_id: "s", task_id: "task", task_type: "local_bash", is_backgrounded: true });
        yield assistant("first");
        yield result({ result: "first" });
        yield msg({ type: "system", subtype: "task_notification", session_id: "s", task_id: "task", tool_use_id: "parent", status: "completed", output_file: "/tmp/task", summary: "done" });
        candidateReady.resolve();
        await secondQueued.promise;
        await tick();
        states.push("--late result--");
        yield result({ result: "late", origin: { kind: "task-notification" } });
        expect((await input.next()).done).toBe(false); // second root yielded now
        states.push("--second yielded--");
        yield init();
        await gate.promise;
        states.push("--released--");
        yield assistant("second");
        yield result({ result: "ok2" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, { onState: (e) => states.push(e.state), queryFn, now: () => "T" });
    const running = host.run();
    await host.send("first");
    await candidateReady.promise;
    await host.send("second");
    secondQueued.resolve();
    await tick();
    await tick();
    states.push("--held--");
    gate.resolve();
    await running;
    host.close();
    console.log("P2", JSON.stringify(states));
    expect(true).toBe(true);
  });

  it("P3: back-to-back roots, second queued during the first turn", async () => {
    const states: string[] = [];
    const gate = deferred();
    const queryFn = makeQueryFn(({ prompt }) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        const input = prompt[Symbol.asyncIterator]();
        expect((await input.next()).done).toBe(false);
        yield init();
        yield assistant("a");
        yield result({ result: "a" });
        expect((await input.next()).done).toBe(false); // second root
        states.push("--second yielded--");
        yield init();
        await gate.promise;
        states.push("--released--");
        yield assistant("b");
        yield result({ result: "b" });
      }
      return asQuery(gen());
    });
    const host = new AgentHost(config, { onState: (e) => states.push(e.state), queryFn, now: () => "T" });
    const running = host.run();
    await host.send("a");
    await host.send("b");
    await tick();
    states.push("--held--");
    gate.resolve();
    await running;
    host.close();
    console.log("P3", JSON.stringify(states));
    expect(true).toBe(true);
  });
});
