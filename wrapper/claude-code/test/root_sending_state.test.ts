import "../../../scripts/test/fixtures/test-isolation.mjs";
// issue #1564: while a wrapper root awaits its first model frame, the state must
// not fall back to a rest state. Q1 re-raises `sending` after a display-only
// success notification result; Q2 raises it when the host hands a queued root to
// the SDK. Each case names the guard it pins; the mutation list is in the issue.
import { describe, expect, it } from "vitest";
import type {
  Options,
  Query,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { AgentHost } from "../src/host.js";
import type { AgentHostOptions } from "../src/host.js";
import type { WrapperConfig } from "@kaoiro/agent-common";

const config: WrapperConfig = {
  agent_id: "test.agent",
  persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P",
  server_url: "ws://localhost:4000/wrapper",
};

const S = "s";
const signal = { signal: new AbortController().signal };
const msg = (shape: unknown): SDKMessage => shape as SDKMessage;

let resultIndex = 0;
const init = (): SDKMessage => msg({ type: "system", subtype: "init", session_id: S });
const taskStarted = (): SDKMessage =>
  msg({ type: "system", subtype: "task_started", session_id: S, task_id: "task", task_type: "local_bash", is_backgrounded: true });
const taskNotification = (): SDKMessage =>
  msg({ type: "system", subtype: "task_notification", session_id: S, task_id: "task", tool_use_id: "parent", status: "completed", output_file: "/tmp/task", summary: "done" });
const rootFrame = (): SDKMessage =>
  msg({ type: "assistant", session_id: S, parent_tool_use_id: null, message: { content: [{ type: "text", text: "working" }] } });
const streamFrame = (): SDKMessage =>
  msg({ type: "stream_event", session_id: S, parent_tool_use_id: null, event: { type: "message_start" } });
const toolResultFrame = (): SDKMessage =>
  msg({ type: "user", session_id: S, parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu", content: "ok" }] } });
/** The turn's own result (no origin). */
const ownResult = (extra: Record<string, unknown> = {}): SDKMessage =>
  msg({ type: "result", subtype: "success", is_error: false, session_id: S, result: "ok", result_index: resultIndex++, ...extra });
/** A late result for a background task, as the CLI returns it with no hook. */
const noteResult = (extra: Record<string, unknown> = {}): SDKMessage =>
  ownResult({ origin: { kind: "task-notification" }, ...extra });

type QueryFn = NonNullable<AgentHostOptions["queryFn"]>;
type QueryArgs = { prompt: AsyncIterable<SDKUserMessage>; options: Options };

interface Rig {
  host: AgentHost;
  /** Emitted states, interleaved with "@label" markers from `mark`. */
  states: string[];
  ends: Array<string | undefined>;
  /** Value of `ends.length` when each marker was placed. */
  endsAt: Record<string, number>;
  obs: Record<string, unknown>;
  mark: (label: string) => void;
}
interface Ctx {
  input: AsyncIterator<SDKUserMessage>;
  options: Options;
  rig: Rig;
}

function makeRig(
  script: (c: Ctx) => AsyncGenerator<SDKMessage, void>,
  hostOptions: Partial<AgentHostOptions> = {},
): Rig {
  const rig = { states: [], ends: [], endsAt: {}, obs: {} } as unknown as Rig;
  rig.mark = (label) => {
    rig.states.push(`@${label}`);
    rig.endsAt[label] = rig.ends.length;
  };
  const queryFn = ((args: QueryArgs) => {
    const c: Ctx = { input: args.prompt[Symbol.asyncIterator](), options: args.options, rig };
    return Object.assign(script(c), { interrupt: async () => {} }) as unknown as Query;
  }) as unknown as QueryFn;
  rig.host = new AgentHost(config, {
    onState: (e) => rig.states.push(e.state),
    onTurnEnd: ({ turnToken }) => rig.ends.push(turnToken),
    queryFn,
    ...hostOptions,
  });
  return rig;
}

async function play(rig: Rig): Promise<void> {
  const running = rig.host.run();
  try {
    await rig.host.send("launch");
    await running;
  } finally {
    rig.host.close();
    await running;
  }
}

/** States emitted between two markers. Both must exist, so a case that never
 *  reached its precondition fails instead of passing on an empty slice. */
function between(rig: Rig, from: string, to: string): string[] {
  const a = rig.states.indexOf(`@${from}`);
  const b = rig.states.indexOf(`@${to}`);
  expect([a >= 0, b > a], `markers ${from}..${to} in ${rig.states.join(",")}`).toEqual([true, true]);
  return rig.states.slice(a + 1, b);
}

const question = {
  question: "Which?",
  header: "Pick",
  multiSelect: false,
  options: [{ label: "A", description: "a" }, { label: "B", description: "b" }],
};

const prompt = (c: Ctx, id: string, text: string): Promise<unknown> =>
  c.options.hooks!.UserPromptSubmit!.at(-1)!.hooks[0]!(
    { hook_event_name: "UserPromptSubmit", session_id: S, prompt_id: id, prompt: text } as never, undefined, signal);

describe("Q1: a display-only success notification result under a frame-less wrapper root", () => {
  it("B1: re-raises sending, and the following init keeps it", async () => {
    const rig = makeRig(async function* (c) {
      await c.input.next();
      c.rig.mark("yielded");
      yield noteResult();
      c.rig.mark("late");
      yield init();
      c.rig.mark("init");
      yield rootFrame();
      c.rig.mark("frame");
      yield ownResult();
    });
    await play(rig);
    // Precondition: the root was still open when the late result was shown.
    expect(rig.endsAt.late).toBe(0);
    expect(between(rig, "yielded", "late")).toEqual(["done", "waiting_input", "sending"]);
    expect(between(rig, "late", "init")).toEqual([]);
    expect(between(rig, "init", "frame")).toEqual(["thinking"]);
  });

  it("B2: with no wrapper root active, the late result and the next init end at rest", async () => {
    const rig = makeRig(async function* (c) {
      await c.input.next();
      yield init();
      yield rootFrame();
      yield ownResult();
      c.rig.mark("first-done");
      yield noteResult();
      c.rig.mark("late");
      yield init();
      c.rig.mark("init");
    });
    await play(rig);
    expect(between(rig, "first-done", "late")).toEqual(["done", "waiting_input"]);
    expect(between(rig, "late", "init")).toEqual(["idle"]);
  });

  it.each([
    ["an assistant frame", rootFrame, ["thinking"]],
    ["a stream-only frame", streamFrame, []],
    ["a tool-result-only frame", toolResultFrame, []],
  ] as const)("B3: raises no sending after %s", async (_name, frame, frameStates) => {
    const rig = makeRig(async function* (c) {
      await c.input.next();
      c.rig.mark("yielded");
      yield frame();
      c.rig.mark("frame");
      yield noteResult();
      c.rig.mark("late");
    });
    await play(rig);
    expect(between(rig, "yielded", "frame")).toEqual(frameStates);
    expect(between(rig, "frame", "late")).toEqual(["done", "waiting_input"]);
  });

  it.each(["permission", "question"] as const)("B4: raises no sending while a live %s wait is open", async (kind) => {
    const pending = new Promise<never>(() => {});
    const rig = makeRig(async function* (c) {
      await c.input.next();
      c.rig.mark("yielded");
      // A wait opened with no model frame seen: only the wait guard can hold.
      if (kind === "permission") void c.options.canUseTool!("Bash", {}, { signal: signal.signal, toolUseID: "tu" } as never);
      else void c.options.canUseTool!("AskUserQuestion", { questions: [question] }, { signal: signal.signal, toolUseID: "tu" } as never);
      await new Promise((resolve) => setTimeout(resolve, 20));
      c.rig.mark("waiting");
      yield noteResult();
      c.rig.mark("late");
    }, { decidePermission: () => pending, decideQuestion: () => pending });
    await play(rig);
    expect(between(rig, "yielded", "waiting")).toEqual([kind === "permission" ? "waiting_permission" : "waiting_question"]);
    expect(between(rig, "waiting", "late")).toEqual(["done", "waiting_input"]);
  });

  it("B5: the root's own result raises no sending", async () => {
    const rig = makeRig(async function* (c) {
      await c.input.next();
      c.rig.mark("yielded");
      yield init();
      yield ownResult();
      c.rig.mark("own");
    });
    await play(rig);
    expect(between(rig, "yielded", "own")).toEqual(["done", "waiting_input"]);
  });

  it("B6: an ambiguous interval's result ends in error with no sending after it", async () => {
    const rig = makeRig(async function* (c) {
      await c.input.next();
      c.rig.mark("yielded");
      // A prompt the host cannot attribute to the wrapper root makes the interval ambiguous.
      await prompt(c, "X", "an unrelated prompt");
      yield noteResult();
      c.rig.mark("late");
    });
    await play(rig);
    expect(between(rig, "yielded", "late")).toEqual(["done", "waiting_input", "error"]);
  });

  it("B6b: a notification result that is an error raises no sending", async () => {
    const rig = makeRig(async function* (c) {
      await c.input.next();
      c.rig.mark("yielded");
      yield noteResult({ is_error: true });
      c.rig.mark("late");
    });
    await play(rig);
    expect(between(rig, "yielded", "late")).toEqual(["error", "waiting_input"]);
  });

  it("B6c: after an interrupt, or after close, the late result raises no sending", async () => {
    const rig = makeRig(async function* (c) {
      await c.input.next();
      await c.rig.host.interrupt();
      c.rig.mark("interrupted");
      yield noteResult();
      c.rig.mark("late");
    });
    await play(rig);
    expect(between(rig, "interrupted", "late")).toEqual(["done", "waiting_input"]);

    const closed = makeRig(async function* (c) {
      await c.input.next();
      void c.rig.host.close();
      c.rig.mark("closed");
      yield noteResult();
      c.rig.mark("late");
    });
    await play(closed);
    expect(between(closed, "closed", "late")).toEqual(["done", "waiting_input"]);
  });
});

describe("Q2: the host hands a queued wrapper root to the SDK", () => {
  it("B6d: a root yielded after close() raises no sending", async () => {
    const rig = makeRig(async function* (c) {
      await c.input.next();
      yield init();
      yield rootFrame();
      await c.rig.host.send("B");
      void c.rig.host.close();
      c.rig.mark("closed");
      yield ownResult();
      // The closed host still drains its queue: B must really be yielded here.
      c.rig.obs.bYielded = (await c.input.next()).done === false;
      c.rig.mark("b-yielded");
    });
    await play(rig);
    expect(rig.obs.bYielded).toBe(true);
    expect(between(rig, "closed", "b-yielded")).toEqual(["done", "waiting_input"]);
  });

  it("B7: a root queued behind a notification candidate is sending at its yield", async () => {
    const rig = makeRig(async function* (c) {
      await c.input.next();
      yield init();
      yield taskStarted();
      yield rootFrame();
      yield ownResult();
      yield taskNotification();
      await c.rig.host.send("second");
      const next = c.input.next();
      c.rig.mark("queued");
      yield noteResult();
      c.rig.mark("late");
      await next;
      c.rig.mark("yielded");
      yield init();
      c.rig.mark("init");
      yield rootFrame();
      yield ownResult();
    });
    await play(rig);
    expect(between(rig, "queued", "late")).toEqual(["done", "waiting_input"]);
    expect(between(rig, "late", "yielded")).toEqual(["sending"]);
    expect(between(rig, "yielded", "init")).toEqual([]);
  });

  it("B8: a root queued during a running turn is sending at its yield", async () => {
    const rig = makeRig(async function* (c) {
      await c.input.next();
      yield init();
      yield rootFrame();
      await c.rig.host.send("second");
      c.rig.mark("pre-result");
      yield ownResult();
      await c.input.next();
      c.rig.mark("yielded");
      yield init();
      c.rig.mark("init");
      yield rootFrame();
      yield ownResult();
    });
    await play(rig);
    expect(between(rig, "pre-result", "yielded")).toEqual(["done", "waiting_input", "sending"]);
    expect(between(rig, "yielded", "init")).toEqual([]);
  });

  it("B9: a single-turn flow emits exactly one sending", async () => {
    const rig = makeRig(async function* (c) {
      await c.input.next();
      yield init();
      yield rootFrame();
      yield ownResult();
    });
    await play(rig);
    expect(rig.states).toEqual(["sending", "thinking", "done", "waiting_input"]);
  });

  it("B10: a foreign-root drain raises nothing; the queued root raises one sending at its yield", async () => {
    const rig = makeRig(async function* (c) {
      await c.input.next();
      await prompt(c, "p1", "launch");
      yield init();
      yield ownResult();
      // A root the host cannot name (a hand-back) holds the input barrier.
      await prompt(c, "F", "hand-back report");
      await c.rig.host.send("second");
      const next = c.input.next();
      yield rootFrame();
      c.rig.mark("foreign-frame");
      yield ownResult();
      c.rig.mark("drained");
      await next;
      c.rig.mark("yielded");
      await prompt(c, "p2", "second");
      yield ownResult();
    });
    await play(rig);
    expect(between(rig, "foreign-frame", "drained")).toEqual(["done", "waiting_input"]);
    expect(between(rig, "drained", "yielded")).toEqual(["sending"]);
  });
});
