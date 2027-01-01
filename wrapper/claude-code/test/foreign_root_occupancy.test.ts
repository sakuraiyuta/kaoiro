import "../../../scripts/test/fixtures/test-isolation.mjs";
// issue #426 stage 1: a root interval whose opener the host cannot name
// (a hand-back turn) holds the input barrier and grants no send authority.
// Each control below names the guard it pins; the mutation log lists the
// production edit that turns it red.

import { DeliveryPolicyController } from "@kaoiro/wrapper-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AbortError } from "@anthropic-ai/claude-agent-sdk";
import type {
  Options,
  Query,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { AgentHost } from "../src/host.js";
import type { AgentHostOptions } from "../src/host.js";
import { INTER_AGENT_TOOL_FQN, RECEIVE_HELD_INPUT_TOOL_FQN } from "@kaoiro/agent-common";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";
import { SharpImageDownsizer, setDefaultImageDownsizer } from "../src/upload.js";
import { buildChunkPayload } from "./helpers.js";
import { recordedPeer } from "./fixtures/native_peer_opener.js";

const config: WrapperConfig = {
  agent_id: "test.agent",
  persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P",
  server_url: "ws://localhost:4000/wrapper",
};

const S = "s";
const signal = { signal: new AbortController().signal };
const msg = (shape: unknown): SDKMessage => shape as SDKMessage;

type QueryFn = NonNullable<AgentHostOptions["queryFn"]>;
type QueryArgs = { prompt: AsyncIterable<SDKUserMessage>; options: Options };

interface Rig {
  host: AgentHost;
  starts: Array<{ token: string; kind: string | undefined }>;
  ends: Array<{ token: string | undefined; detail?: string; cancellation?: string }>;
  freezes: Array<string | undefined>;
  states: string[];
  envelopes: Envelope[];
  decisions: Array<{ kind: string; reason?: string }>;
  warnings: string[];
  hostEnds: string[];
  obs: Record<string, unknown>;
}
interface Ctx {
  input: AsyncIterator<SDKUserMessage>;
  options: Options;
  rig: Rig;
}

const NOTE_TEXT = (task = "task", parent = "parent") =>
  `<task-notification><task-id>${task}</task-id><tool-use-id>${parent}</tool-use-id>` +
  `<status>completed</status><output-file>/tmp/${task}</output-file><summary>done</summary></task-notification>`;

const initFrame = (session = S): SDKMessage => msg({ type: "system", subtype: "init", session_id: session });
const taskStarted = (task = "task"): SDKMessage =>
  msg({ type: "system", subtype: "task_started", session_id: S, task_id: task, task_type: "local_bash", is_backgrounded: true });
const taskNotification = (task = "task", parent = "parent"): SDKMessage =>
  msg({ type: "system", subtype: "task_notification", session_id: S, task_id: task, tool_use_id: parent, status: "completed", output_file: `/tmp/${task}`, summary: "done" });
const rootFrame = (session = S): SDKMessage =>
  msg({ type: "assistant", session_id: session, parent_tool_use_id: null, message: { content: [{ type: "text", text: "working" }] } });
const childFrame = (session = S): SDKMessage =>
  msg({ type: "assistant", session_id: session, parent_tool_use_id: "toolu_child", message: { content: [{ type: "text", text: "child" }] } });
const res = (index: number | undefined, extra: Record<string, unknown> = {}): SDKMessage =>
  msg({
    type: "result", subtype: "success", is_error: false, session_id: S, uuid: `u${index}`, result: "ok",
    ...(index === undefined ? {} : { result_index: index }), ...extra,
  });

function fire(c: Ctx, name: "UserPromptSubmit" | "PreToolUse", payload: Record<string, unknown>, toolUseId?: string): Promise<unknown> {
  return c.options.hooks![name]!.at(-1)!.hooks[0]!(
    { hook_event_name: name, session_id: S, ...payload } as never, toolUseId, signal);
}
const prompt = (c: Ctx, id: string, text: string, extra: Record<string, unknown> = {}): Promise<unknown> =>
  fire(c, "UserPromptSubmit", { prompt_id: id, prompt: text, ...extra });
const sendTool = (c: Ctx, promptId: string, toolUseId: string): Promise<unknown> =>
  fire(c, "PreToolUse", { prompt_id: promptId, tool_name: INTER_AGENT_TOOL_FQN, tool_use_id: toolUseId }, toolUseId);

/** Whether the SDK's next input pull produced a turn, ended, or is still held. */
async function pull(next: Promise<IteratorResult<SDKUserMessage>>, ms = 60): Promise<"turn" | "ended" | "held"> {
  let outcome: "turn" | "ended" | "held" = "held";
  void next.then((step) => { outcome = step.done === true ? "ended" : "turn"; });
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(ms);
  else await new Promise<void>((resolve) => setTimeout(resolve, ms));
  return outcome;
}

function makeRig(script: (c: Ctx) => AsyncGenerator<SDKMessage, void>): Rig {
  const rig = {
    starts: [], ends: [], freezes: [], states: [], envelopes: [],
    decisions: [], warnings: [], hostEnds: [], obs: {},
  } as unknown as Rig;
  const queryFn = ((args: QueryArgs) => {
    const c: Ctx = { input: args.prompt[Symbol.asyncIterator](), options: args.options, rig };
    return Object.assign(script(c), { interrupt: async () => {} }) as unknown as Query;
  }) as unknown as QueryFn;
  const deliveryPolicy = new DeliveryPolicyController();
  deliveryPolicy.acceptJoin({}, deliveryPolicy.beginJoin());
  rig.host = new AgentHost(config, {
    deliveryPolicy,
    onState: (e) => { rig.states.push(e.state); rig.envelopes.push(e); },
    warn: (message) => { rig.warnings.push(message); },
    queryFn,
    onTurnStart: ({ turnToken, kind }) => rig.starts.push({ token: turnToken, kind }),
    onTurnEnd: ({ turnToken, error, cancellation }) => rig.ends.push({
      token: turnToken,
      ...(error?.detail === undefined ? {} : { detail: error.detail }),
      ...(cancellation === undefined ? {} : { cancellation: cancellation.kind }),
    }),
    onAdmissionFailStop: ({ turnToken }) => rig.freezes.push(turnToken),
    onPushedInputDecision: ({ kind, reason }) => rig.decisions.push({ kind, ...(reason === undefined ? {} : { reason }) }),
    onHostEnd: ({ kind }) => rig.hostEnds.push(kind),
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

/** Wrapper turn "launch" (prompt p1), optionally leaving a background task
 * behind, ended by result index 0. */
async function* firstTurn(c: Ctx, options: { background?: boolean } = {}): AsyncGenerator<SDKMessage, void> {
  await c.input.next();
  await prompt(c, "p1", "launch");
  yield initFrame();
  if (options.background === true) yield taskStarted();
  yield res(0);
}

describe("peer completion", () => {
  it.each([
    "clean", "permission", "operator", "question", "notification fold",
    "unregistered", "tainted", "foreign hook", "task result", "handoff result",
    "late result", "interrupt",
  ])("checks the first waiting_input after a %s turn", async (mode) => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c);
      const text = mode === "tainted" ? NOTE_TEXT() : "next";
      await c.rig.host.send(text, undefined, ["cid"], "peer", {
        source: mode === "operator" ? "operator" : "peer",
      });
      const input = (await c.input.next()).value;
      if (mode !== "unregistered") {
        await prompt(c, "p2", input.message.content);
      }
      yield rootFrame();
      if (mode === "question") {
        c.rig.host.setPendingQuestion({ request_id: "q", questions: [], ts: "now" });
        c.rig.host.setPendingQuestion(null);
      } else if (mode === "permission") {
        c.rig.host.setPendingPermission({ request_id: "p", tool_name: "Bash", ts: "now" });
        c.rig.host.setPendingPermission(null);
      } else if (mode === "notification fold") {
        yield taskStarted();
        yield taskNotification();
        await prompt(c, "p2", NOTE_TEXT());
      } else if (mode === "tainted") {
        await prompt(c, "p2", text, { source: "system" });
      } else if (mode === "foreign hook") {
        await prompt(c, "foreign", "A new SDK prompt");
      } else if (mode === "interrupt") {
        await c.rig.host.interrupt();
      }
      const origin = mode === "task result" ? { kind: "task-notification" }
        : mode === "handoff result" ? { kind: "peer" } : undefined;
      yield res(mode === "late result" ? 0 : 1, origin ? { origin } : {});
    });
    await play(rig);
    const waits = rig.envelopes.filter(e => e.state === "waiting_input");
    expect(waits[0]?.ext.turn_origin).toBeUndefined();
    expect(waits[1]?.state).toBe("waiting_input");
    expect(waits[1]?.ext.turn_origin)
      .toBe(["clean", "permission"].includes(mode) ? "peer" : undefined);
  });
});

describe("foreign root occupancy (issue #426 stage 1)", () => {
  it("holds the next input through an unmatched root interval, grants no token, then drains", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c);
      await prompt(c, "F", "hand-back report");
      await sendTool(c, "F", "root-call");
      c.rig.obs.rootBound = (await c.rig.host.toolOrigins.resolve("root-call")) !== undefined;
      await c.rig.host.send("second");
      const next = c.input.next();
      c.rig.obs.blockedBefore = (await pull(next)) === "held";
      yield rootFrame();
      c.rig.obs.blockedMid = (await pull(next)) === "held";
      yield res(1);
      c.rig.obs.releasedAfter = (await pull(next)) === "turn";
      await prompt(c, "p2", "second");
      yield res(2);
    });
    await play(rig);
    expect(rig.obs).toEqual({ rootBound: false, blockedBefore: true, blockedMid: true, releasedAfter: true });
    expect(rig.starts.map(({ kind }) => kind)).toEqual([undefined, undefined]);
    expect(rig.ends).toHaveLength(2);
    expect(rig.freezes).toEqual([]);
    expect(rig.states.filter((state) => state === "error")).toEqual([]);
  });

  it("establishes nothing from child-only activity", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c);
      yield childFrame();
      await c.rig.host.send("second");
      const next = c.input.next();
      c.rig.obs.released = (await pull(next)) === "turn";
      await prompt(c, "p2", "second");
      yield res(1);
    });
    await play(rig);
    expect(rig.obs).toEqual({ released: true });
    expect(rig.freezes).toEqual([]);
  });

  it("holds and drains a frame-only root interval, and a first notification hook grants no token", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c, { background: true });
      yield rootFrame();
      await c.rig.host.send("second");
      const next = c.input.next();
      c.rig.obs.blockedBefore = (await pull(next)) === "held";
      yield taskNotification();
      await prompt(c, "F", NOTE_TEXT());
      c.rig.obs.startsAfterHook = c.rig.starts.length;
      c.rig.obs.blockedAfterHook = (await pull(next)) === "held";
      yield res(1);
      c.rig.obs.released = (await pull(next, 200)) === "turn";
      await prompt(c, "p2", "second");
      yield res(2);
    });
    await play(rig);
    expect(rig.obs).toEqual({ blockedBefore: true, startsAfterHook: 1, blockedAfterHook: true, released: true });
    expect(rig.freezes).toEqual([]);
    expect(rig.warnings.filter((line) => line.includes("invariant"))).toEqual([]);
  });

  it("folds a same-ID notification hook into the foreign interval without a token", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c, { background: true });
      await prompt(c, "F", "hand-back report");
      yield taskNotification();
      await prompt(c, "F", NOTE_TEXT());
      await c.rig.host.send("second");
      const next = c.input.next();
      yield res(1);
      c.rig.obs.releasedWithoutCandidateWait = (await pull(next, 200)) === "turn";
      await prompt(c, "p2", "second");
      yield res(2);
    });
    await play(rig);
    expect(rig.obs).toEqual({ releasedWithoutCandidateWait: true });
    expect(rig.starts).toHaveLength(2);
    expect(rig.freezes).toEqual([]);
  });

  it("keeps the barrier through conversation_reset and an interrupt ACK", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c);
      await prompt(c, "F", "hand-back report");
      await c.rig.host.send("second");
      const next = c.input.next();
      yield msg({ type: "conversation_reset", session_id: S });
      c.rig.obs.afterReset = (await pull(next)) === "held";
      await c.rig.host.interrupt();
      c.rig.obs.afterInterrupt = (await pull(next)) === "held";
      yield res(1);
      c.rig.obs.released = (await pull(next)) === "turn";
      await prompt(c, "p2", "second");
      yield res(2);
    });
    await play(rig);
    expect(rig.obs).toEqual({ afterReset: true, afterInterrupt: true, released: true });
    expect(rig.freezes).toEqual([]);
  });

  it("fails stop at once on a session rebind frame under occupancy, before any result", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c);
      await prompt(c, "F", "hand-back report");
      await c.rig.host.send("second");
      const next = c.input.next();
      yield initFrame("other");
      c.rig.obs.freezesAtRebind = c.rig.freezes.length;
      c.rig.obs.pull = await pull(next);
      yield res(1, { session_id: "other" });
    });
    await play(rig);
    expect(rig.obs).toEqual({ freezesAtRebind: 1, pull: "ended" });
    expect(rig.ends.find(({ detail }) => detail?.includes("SDK stream ended"))).toBeUndefined();
    expect(rig.ends.map(({ cancellation }) => cancellation)).toContain("admission_fail_stop");
  });

  it.each([
    { name: "wrong session", result: res(1, { session_id: "other" }) },
    { name: "missing session_id", result: res(1, { session_id: undefined }) },
    { name: "missing result_index", result: res(undefined) },
    { name: "regressing result_index", result: res(0, { uuid: "different" }) },
  ])("fails stop, ownerless, on a foreign terminal with $name", async ({ result }) => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c);
      await prompt(c, "F", "hand-back report");
      await c.rig.host.send("second");
      const next = c.input.next();
      yield rootFrame();
      yield result;
      c.rig.obs.freezes = c.rig.freezes.length;
      c.rig.obs.pull = await pull(next);
    });
    await play(rig);
    expect(rig.obs).toEqual({ freezes: 1, pull: "ended" });
    expect(rig.freezes).toEqual([undefined]);
    expect(rig.ends.map(({ cancellation }) => cancellation)).toContain("admission_fail_stop");
  });

  it("fails stop, ownerless, when the stream ends under occupancy", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c);
      await prompt(c, "F", "hand-back report");
      await c.rig.host.send("second");
    });
    await play(rig);
    expect(rig.freezes).toEqual([undefined]);
    expect(rig.states).toContain("error");
    expect(rig.ends.map(({ cancellation }) => cancellation)).toContain("admission_fail_stop");
  });

  it("does not drain a fresh-ID overlap that matches a pending notification", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c, { background: true });
      await prompt(c, "F", "hand-back report");
      yield taskNotification();
      await prompt(c, "Q", NOTE_TEXT());
      await c.rig.host.send("second");
      const next = c.input.next();
      yield res(1);
      c.rig.obs.freezes = c.rig.freezes.length;
      c.rig.obs.pull = await pull(next);
    });
    await play(rig);
    expect(rig.obs).toEqual({ freezes: 1, pull: "ended" });
    expect(rig.starts).toHaveLength(1);
  });

  it("does not settle an admitted notification when a fresh-ID interval overlaps it", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c, { background: true });
      yield taskNotification();
      await prompt(c, "N", NOTE_TEXT());
      await prompt(c, "B", "hand-back report");
      await c.rig.host.send("third");
      const next = c.input.next();
      yield res(1, { origin: { kind: "task-notification" } });
      c.rig.obs.freezes = c.rig.freezes.length;
      c.rig.obs.notificationEnds = c.rig.ends.filter(({ token }) => token === c.rig.starts[1]?.token).length;
      c.rig.obs.pull = await pull(next);
    });
    await play(rig);
    expect(rig.starts.map(({ kind }) => kind)).toEqual([undefined, "sdk_notification"]);
    expect(rig.obs).toEqual({ freezes: 1, notificationEnds: 0, pull: "ended" });
  });

  it("ignores an exact retired duplicate and fails stop on a reused index with another identity", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c);
      await prompt(c, "F", "hand-back report");
      yield rootFrame();
      yield res(1);
      await c.rig.host.send("second");
      await c.input.next();
      await prompt(c, "p2", "second");
      yield res(1);
      c.rig.obs.endsAfterDuplicate = c.rig.ends.length;
      c.rig.obs.freezesAfterDuplicate = c.rig.freezes.length;
      yield res(1, { uuid: "other-identity" });
      c.rig.obs.freezesAfterConflict = c.rig.freezes.length;
    });
    await play(rig);
    expect(rig.obs).toEqual({ endsAfterDuplicate: 1, freezesAfterDuplicate: 0, freezesAfterConflict: 1 });
  });

  it("holds an input queued after the pull under occupancy", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c);
      await prompt(c, "F", "hand-back report");
      const next = c.input.next();
      await c.rig.host.send("second");
      c.rig.obs.held = (await pull(next)) === "held";
      yield res(1);
      c.rig.obs.released = (await pull(next)) === "turn";
      await prompt(c, "p2", "second");
      yield res(2);
    });
    await play(rig);
    expect(rig.obs).toEqual({ held: true, released: true });
  });

  it("keeps a pull that is already waiting on a candidate held when occupancy starts and the candidate is folded", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c, { background: true });
      yield taskNotification();
      await c.rig.host.send("second");
      const next = c.input.next();
      c.rig.obs.heldByCandidate = (await pull(next)) === "held";
      await prompt(c, "F", "hand-back report");
      await prompt(c, "F", NOTE_TEXT());
      c.rig.obs.heldByOccupancy = (await pull(next)) === "held";
      yield res(1);
      c.rig.obs.released = (await pull(next)) === "turn";
      await prompt(c, "p2", "second");
      yield res(2);
    });
    await play(rig);
    expect(rig.obs).toEqual({ heldByCandidate: true, heldByOccupancy: true, released: true });
    expect(rig.freezes).toEqual([]);
  });

  it("resolves a pending pushed receipt as foreign_occupancy and never yields it", async () => {
    const rig = makeRig(async function* (c) {
      await c.input.next();
      await prompt(c, "p1", "launch");
      yield initFrame();
      c.rig.obs.pushed = c.rig.host.pushLiveInput({
        kind: "fold", text: (foldId) => `fold ${foldId}`, envelopes: [], conversationIds: [],
      });
      yield res(0);
      await prompt(c, "F", "hand-back report");
      const next = c.input.next();
      c.rig.obs.pull = await pull(next);
    });
    await play(rig);
    expect(rig.obs).toEqual({ pushed: { kind: "pushed" }, pull: "held" });
    expect(rig.decisions).toEqual([{ kind: "unknown", reason: "foreign_occupancy" }]);
  });

  describe("notification candidate clocks", () => {
    it("does not arm a candidate that appears during occupancy", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const rig = makeRig(async function* (c) {
          yield* firstTurn(c, { background: true });
          await prompt(c, "F", "hand-back report");
          yield taskNotification();
          await c.rig.host.send("second");
          const next = c.input.next();
          await vi.advanceTimersByTimeAsync(11_000);
          yield res(1);
          c.rig.obs.heldByRearmedCandidate = (await pull(next)) === "held";
          await vi.advanceTimersByTimeAsync(11_000);
          c.rig.obs.releasedAfterRearm = (await pull(next)) === "turn";
          await prompt(c, "p2", "second");
          yield res(2);
        });
        await play(rig);
        expect(rig.obs).toEqual({ heldByRearmedCandidate: true, releasedAfterRearm: true });
      } finally {
        vi.useRealTimers();
      }
    });

    it("pauses a candidate armed before occupancy and rearms it in full at the drain", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const rig = makeRig(async function* (c) {
          yield* firstTurn(c, { background: true });
          yield taskNotification();
          await prompt(c, "F", "hand-back report");
          await c.rig.host.send("second");
          const next = c.input.next();
          await vi.advanceTimersByTimeAsync(11_000);
          yield res(1);
          c.rig.obs.heldByRearmedCandidate = (await pull(next)) === "held";
          await vi.advanceTimersByTimeAsync(11_000);
          c.rig.obs.releasedAfterRearm = (await pull(next)) === "turn";
          await prompt(c, "p2", "second");
          yield res(2);
        });
        await play(rig);
        expect(rig.obs).toEqual({ heldByRearmedCandidate: true, releasedAfterRearm: true });
        expect(rig.freezes).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("unique wrapper recognition (issue #426 stage 1)", () => {
  const TAG_PROSE = "explain what a <task-notification> tag is";

  /** One wrapper turn: `body` fires its hooks and tool call and ends with an
   * originless result; the counts after that result are recorded. */
  function wrapperRig(body: (c: Ctx) => AsyncGenerator<SDKMessage, void>): Rig {
    return makeRig(async function* (c) {
      await c.input.next();
      yield initFrame();
      yield* body(c);
      c.rig.obs.endsAfterResult = c.rig.ends.length;
      c.rig.obs.freezes = c.rig.freezes.length;
    });
  }
  async function playWith(rig: Rig, text: string): Promise<void> {
    const running = rig.host.run();
    try {
      await rig.host.send(text);
      await running;
    } finally {
      rig.host.close();
      await running;
    }
  }
  const bound = async (c: Ctx, promptId: string): Promise<boolean> => {
    await sendTool(c, promptId, `call-${promptId}`);
    const origin = c.rig.host.toolOrigins.resolve(`call-${promptId}`);
    let found = false;
    // resolve() stays pending while the live turn never bound the call.
    void origin.then((value) => { found = value !== undefined; });
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    return found;
  };
  const SETTLED = { bound: true, endsAfterResult: 1, freezes: 0 };
  const FAIL_STOPPED = { bound: false, endsAfterResult: 0, freezes: 1 };

  it("c1: prose containing the literal tag registers, settles and does not fail stop", async () => {
    const rig = wrapperRig(async function* (c) {
      await prompt(c, "p1", TAG_PROSE);
      c.rig.obs.bound = await bound(c, "p1");
      yield res(0);
    });
    await playWith(rig, TAG_PROSE);
    expect(rig.obs).toEqual(SETTLED);
  });

  it("c2: a duplicate same-ID hook with the identical text does not taint the owner", async () => {
    const rig = wrapperRig(async function* (c) {
      await prompt(c, "p1", TAG_PROSE);
      await prompt(c, "p1", TAG_PROSE);
      c.rig.obs.bound = await bound(c, "p1");
      yield res(0);
    });
    await playWith(rig, TAG_PROSE);
    expect(rig.obs).toEqual(SETTLED);
  });

  it.each([
    { name: "system source", extra: { source: "system" } },
    { name: "another session", extra: { session_id: "other" } },
  ])("c2 negative: a same-ID duplicate with $name still taints the owner", async ({ extra }) => {
    const rig = wrapperRig(async function* (c) {
      await prompt(c, "p1", TAG_PROSE);
      await prompt(c, "p1", TAG_PROSE, extra);
      c.rig.obs.bound = await bound(c, "p1");
      yield res(0);
    });
    await playWith(rig, TAG_PROSE);
    expect(rig.obs.bound).toBe(false);
  });

  it("c3: a fresh-ID notification-only hook during a wrapper turn makes its originless result fail stop", async () => {
    const rig = wrapperRig(async function* (c) {
      yield taskStarted();
      await prompt(c, "p1", "launch");
      yield taskNotification();
      await prompt(c, "n1", NOTE_TEXT());
      c.rig.obs.bound = await bound(c, "p1");
      yield res(0);
    });
    await playWith(rig, "launch");
    expect(rig.obs).toMatchObject({ endsAfterResult: 0, freezes: 1 });
  });

  it("c4: wrapper text equal to a pending notification's rendering is not registered and fails stop", async () => {
    const rig = wrapperRig(async function* (c) {
      yield taskStarted();
      yield taskNotification();
      await prompt(c, "w1", NOTE_TEXT());
      c.rig.obs.bound = await bound(c, "w1");
      yield res(0);
    });
    await playWith(rig, NOTE_TEXT());
    expect(rig.obs).toEqual(FAIL_STOPPED);
  });

  it.each([
    { name: "a system-source hook", extra: { source: "system" } },
    { name: "a hook of another session", extra: { session_id: "other" } },
  ])("$name with the wrapper's exact text is not uniquely recognized", async ({ extra }) => {
    const rig = wrapperRig(async function* (c) {
      await prompt(c, "w1", "launch", extra);
      c.rig.obs.bound = await bound(c, "w1");
      yield res(0);
    });
    await playWith(rig, "launch");
    expect(rig.obs).toEqual(FAIL_STOPPED);
  });

  it("a text match does not repair an interval that is already ambiguous", async () => {
    const rig = wrapperRig(async function* (c) {
      await prompt(c, "p1", "launch");
      await prompt(c, "other", "unrelated root prompt");
      await prompt(c, "p1", "launch");
      c.rig.obs.bound = await bound(c, "p1");
      yield res(0);
    });
    await playWith(rig, "launch");
    expect(rig.obs).toMatchObject({ endsAfterResult: 0, freezes: 1 });
  });
});

describe("terminal validation under a live owner (issue #426 stage 1)", () => {
  const PEER_A = { kind: "peer", senderTaskId: "child-a", handback: true };

  async function playFirst(rig: Rig): Promise<void> {
    await play(rig);
  }

  it.each([
    { name: "another session, after interval ambiguity is already established", frame: res(0, { session_id: "other-session" }), ambiguous: true },
    { name: "another session", frame: res(0, { session_id: "other-session" }), ambiguous: false },
    { name: "no result_index", frame: res(undefined), ambiguous: false },
  ])("fails stop on a wrapper-owned terminal with $name", async ({ frame, ambiguous }) => {
    const rig = makeRig(async function* (c) {
      await c.input.next();
      await prompt(c, "p1", "launch");
      yield initFrame();
      if (ambiguous) await prompt(c, "F", "foreign overlap");
      yield frame;
      c.rig.obs.endsAtResult = c.rig.ends.length;
      c.rig.obs.freezesAtResult = c.rig.freezes.length;
      c.rig.obs.bound = false;
    });
    await playFirst(rig);
    expect(rig.obs).toMatchObject({ endsAtResult: 0, freezesAtResult: 1 });
    expect(rig.freezes).toEqual([rig.starts[0]!.token]);
  });

  it.each([
    { name: "a missing session_id", session: undefined },
    { name: "an empty session_id", session: "" },
  ])("fails stop on a wrapper-owned terminal with $name", async ({ session }) => {
    const rig = makeRig(async function* (c) {
      await c.input.next();
      await prompt(c, "p1", "launch");
      yield initFrame();
      yield res(0, { session_id: session });
      c.rig.obs.endsAtResult = c.rig.ends.length;
      c.rig.obs.freezesAtResult = c.rig.freezes.length;
    });
    await playFirst(rig);
    expect(rig.obs).toEqual({ endsAtResult: 0, freezesAtResult: 1 });
  });

  it.each([
    { name: "a missing session_id", session: undefined },
    { name: "an empty session_id", session: "" },
  ])("fails stop on a notification-owned terminal with $name", async ({ session }) => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c, { background: true });
      yield taskNotification();
      await prompt(c, "N", NOTE_TEXT());
      yield res(1, { session_id: session, origin: { kind: "task-notification" } });
      c.rig.obs.notificationEnds = c.rig.ends.filter(({ token }) => token === c.rig.starts[1]?.token).length;
      c.rig.obs.freezes = c.rig.freezes.length;
    });
    await playFirst(rig);
    expect(rig.obs).toEqual({ notificationEnds: 0, freezes: 1 });
  });

  it("accepts the first result's own session for a startup error that no hook or frame preceded", async () => {
    const rig = makeRig(async function* (c) {
      await c.input.next();
      yield res(0, { session_id: "first-seen", subtype: "error_during_execution", is_error: true });
      c.rig.obs.endsAtResult = c.rig.ends.length;
      c.rig.obs.freezesAtResult = c.rig.freezes.length;
    });
    await playFirst(rig);
    expect(rig.obs).toEqual({ endsAtResult: 1, freezesAtResult: 0 });
  });

  it("holds a result before the first init to the session its root hook was matched in", async () => {
    const rig = makeRig(async function* (c) {
      await c.input.next();
      await prompt(c, "p1", "launch");
      yield res(0, { session_id: "another-session" });
      c.rig.obs.endsAtResult = c.rig.ends.length;
      c.rig.obs.freezesAtResult = c.rig.freezes.length;
    });
    await playFirst(rig);
    expect(rig.obs).toEqual({ endsAtResult: 0, freezesAtResult: 1 });
  });

  it.each([
    { name: "regressing", index: 0, ends: 1, freezes: 1 },
    { name: "advancing", index: 1, ends: 2, freezes: 0 },
  ])("keeps the run's index boundary across an idle session rebind ($name index)", async ({ index, ends, freezes }) => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c);
      yield initFrame("s2");
      await c.rig.host.send("second");
      await c.input.next();
      await prompt(c, "p2", "second", { session_id: "s2" });
      yield res(index, { session_id: "s2", uuid: "u-s2" });
      c.rig.obs.endsAtResult = c.rig.ends.length;
      c.rig.obs.freezesAtResult = c.rig.freezes.length;
    });
    await play(rig);
    expect(rig.obs).toEqual({ endsAtResult: ends, freezesAtResult: freezes });
  });

  it("fails stop on a wrapper-owned terminal whose index regresses", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c);
      await c.rig.host.send("second");
      await c.input.next();
      await prompt(c, "p2", "second");
      yield res(0, { uuid: "u-again" });
      c.rig.obs.endsAtResult = c.rig.ends.length;
      c.rig.obs.freezesAtResult = c.rig.freezes.length;
    });
    await play(rig);
    expect(rig.obs).toEqual({ endsAtResult: 1, freezesAtResult: 1 });
  });

  it.each([
    { name: "another session", frame: res(1, { session_id: "other-session", origin: { kind: "task-notification" } }) },
    { name: "no result_index", frame: res(undefined, { origin: { kind: "task-notification" } }) },
    { name: "a regressing result_index", frame: res(0, { uuid: "u-again", origin: { kind: "task-notification" } }) },
  ])("fails stop on a notification-owned terminal with $name", async ({ frame }) => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c, { background: true });
      yield taskNotification();
      await prompt(c, "N", NOTE_TEXT());
      yield frame;
      c.rig.obs.notificationEnds = c.rig.ends.filter(({ token }) => token === c.rig.starts[1]?.token).length;
      c.rig.obs.freezes = c.rig.freezes.length;
    });
    await play(rig);
    expect(rig.starts.map(({ kind }) => kind)).toEqual([undefined, "sdk_notification"]);
    expect(rig.obs).toEqual({ notificationEnds: 0, freezes: 1 });
  });

  it("an ambiguous wrapper interval that receives a notification-origin terminal stops admission and loses its send binding", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c);
      yield taskStarted();
      await c.rig.host.send("second");
      await c.input.next();
      await prompt(c, "p2", "second");
      await prompt(c, "F", "foreign overlap");
      yield res(1, { origin: { kind: "task-notification" } });
      c.rig.obs.endsAtResult = c.rig.ends.length;
      c.rig.obs.freezes = c.rig.freezes.length;
      c.rig.obs.bound = await (async () => {
        await sendTool(c, "p2", "call-after");
        const origin = c.rig.host.toolOrigins.resolve("call-after");
        let found = false;
        void origin.then((value) => { found = value !== undefined; });
        await new Promise<void>((resolve) => setTimeout(resolve, 30));
        return found;
      })();
    });
    await play(rig);
    expect(rig.obs).toEqual({ endsAtResult: 1, freezes: 1, bound: false });
  });

  it("does not let a stale ownerless result lower the run's index boundary", async () => {
    const rig = makeRig(async function* (c) {
      await c.input.next();
      await prompt(c, "p1", "launch");
      yield initFrame();
      yield res(5);
      yield res(1, { uuid: "stale", origin: { kind: "task-notification" } });
      await prompt(c, "F", "hand-back report");
      yield rootFrame();
      yield res(3, { uuid: "regressing" });
      c.rig.obs.freezes = c.rig.freezes.length;
    });
    await play(rig);
    expect(rig.obs).toEqual({ freezes: 1 });
  });

  it("treats an exact retired repeat as a duplicate", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c);
      await prompt(c, "F", "hand-back report");
      yield res(1, { uuid: "u-peer", origin: PEER_A });
      yield res(1, { uuid: "u-peer", origin: PEER_A });
      c.rig.obs.freezes = c.rig.freezes.length;
    });
    await play(rig);
    expect(rig.obs).toEqual({ freezes: 0 });
  });

  it.each([
    { name: "another peer sender", frame: res(1, { uuid: "u-peer", origin: { ...PEER_A, senderTaskId: "child-b" } }) },
    { name: "a dropped hand-back flag", frame: res(1, { uuid: "u-peer", origin: { kind: "peer", senderTaskId: "child-a" } }) },
    { name: "another terminal outcome", frame: res(1, { uuid: "u-peer", origin: PEER_A, subtype: "error_during_execution", is_error: true }) },
    { name: "another terminal reason", frame: res(1, { uuid: "u-peer", origin: PEER_A, terminal_reason: "aborted_streaming" }) },
  ])("fails stop when a retired index is reused with $name", async ({ frame }) => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c);
      await prompt(c, "F", "hand-back report");
      yield res(1, { uuid: "u-peer", origin: PEER_A });
      yield frame;
      c.rig.obs.freezes = c.rig.freezes.length;
    });
    await play(rig);
    expect(rig.obs).toEqual({ freezes: 1 });
  });
});

describe("one session binding per live interval (issue #426 stage 1)", () => {
  type Evidence =
    | { at: "hook"; id: string; session: string }
    | { at: "init"; session: string }
    | { at: "frame"; session: string }
    | { at: "child"; session: string }
    /** A result that ends nothing: a late notification-origin continuation. */
    | { at: "late"; session: string };

  interface Row {
    name: string;
    /** Wrapper turn 1 (no session known yet), or turn 2 after a turn in "s". */
    turn: 1 | 2;
    evidence: Evidence[];
    result: string | undefined;
    outcome: "completes" | "fails";
  }

  const hook = (id: string, session: string): Evidence => ({ at: "hook", id, session });
  const init = (session: string): Evidence => ({ at: "init", session });
  const frame = (session: string): Evidence => ({ at: "frame", session });
  const child = (session: string): Evidence => ({ at: "child", session });
  const late = (session: string): Evidence => ({ at: "late", session });

  const ROWS: Row[] = [
    // First turn: no session is known when the interval opens.
    { name: "hook S, init S, result S", turn: 1, evidence: [hook("p1", "s"), init("s")], result: "s", outcome: "completes" },
    { name: "hook S, result S (no init)", turn: 1, evidence: [hook("p1", "s")], result: "s", outcome: "completes" },
    { name: "init S, hook S, result S", turn: 1, evidence: [init("s"), hook("p1", "s")], result: "s", outcome: "completes" },
    { name: "hook S, hook' S, init S, result S", turn: 1, evidence: [hook("p1", "s"), hook("p1b", "s"), init("s")], result: "s", outcome: "completes" },
    { name: "hook S, init S, root frame S, child frame S, result S", turn: 1, evidence: [hook("p1", "s"), init("s"), frame("s"), child("s")], result: "s", outcome: "completes" },
    { name: "no evidence, result S (startup error)", turn: 1, evidence: [], result: "s", outcome: "completes" },
    { name: "hook S, init T, result T", turn: 1, evidence: [hook("p1", "s"), init("t")], result: "t", outcome: "fails" },
    { name: "hook S, init T, result S", turn: 1, evidence: [hook("p1", "s"), init("t")], result: "s", outcome: "fails" },
    { name: "init S, hook T, result S", turn: 1, evidence: [init("s"), hook("p1", "t")], result: "s", outcome: "fails" },
    { name: "init S, hook T, result T", turn: 1, evidence: [init("s"), hook("p1", "t")], result: "t", outcome: "fails" },
    { name: "hook S, hook' T, result S", turn: 1, evidence: [hook("p1", "s"), hook("p1b", "t")], result: "s", outcome: "fails" },
    { name: "hook S, hook' T, result T", turn: 1, evidence: [hook("p1", "s"), hook("p1b", "t")], result: "t", outcome: "fails" },
    { name: "hook S, result T (no init)", turn: 1, evidence: [hook("p1", "s")], result: "t", outcome: "fails" },
    { name: "hook S, init S, root frame T, result S", turn: 1, evidence: [hook("p1", "s"), init("s"), frame("t")], result: "s", outcome: "fails" },
    { name: "hook S, init S, child frame T, result S", turn: 1, evidence: [hook("p1", "s"), init("s"), child("t")], result: "s", outcome: "fails" },
    { name: "hook S, init S, result missing", turn: 1, evidence: [hook("p1", "s"), init("s")], result: undefined, outcome: "fails" },
    { name: "no evidence, result missing", turn: 1, evidence: [], result: undefined, outcome: "fails" },
    // Second turn: "s" is already known when the interval opens.
    { name: "known S, hook S, result S", turn: 2, evidence: [hook("p2", "s")], result: "s", outcome: "completes" },
    { name: "known S, hook S, init S, root frame S, result S", turn: 2, evidence: [hook("p2", "s"), init("s"), frame("s")], result: "s", outcome: "completes" },
    { name: "known S, no evidence, result S", turn: 2, evidence: [], result: "s", outcome: "completes" },
    { name: "known S, no evidence, result T", turn: 2, evidence: [], result: "t", outcome: "fails" },
    { name: "known S, hook T, result T", turn: 2, evidence: [hook("p2", "t")], result: "t", outcome: "fails" },
    { name: "known S, hook T, result S", turn: 2, evidence: [hook("p2", "t")], result: "s", outcome: "fails" },
    { name: "known S, hook S, init T, result T", turn: 2, evidence: [hook("p2", "s"), init("t")], result: "t", outcome: "fails" },
    { name: "known S, hook S, init T, result S", turn: 2, evidence: [hook("p2", "s"), init("t")], result: "s", outcome: "fails" },
    { name: "known S, hook S, hook' T, result S", turn: 2, evidence: [hook("p2", "s"), hook("p2b", "t")], result: "s", outcome: "fails" },
    { name: "known S, hook S, root frame T, result S", turn: 2, evidence: [hook("p2", "s"), frame("t")], result: "s", outcome: "fails" },
    // A result that ends nothing is session evidence like any other frame.
    { name: "late result S, hook S, result S", turn: 1, evidence: [late("s"), hook("p1", "s")], result: "s", outcome: "completes" },
    { name: "late result S, result S", turn: 1, evidence: [late("s")], result: "s", outcome: "completes" },
    { name: "late result S, hook T, result T", turn: 1, evidence: [late("s"), hook("p1", "t")], result: "t", outcome: "fails" },
    { name: "late result S, hook T, result S", turn: 1, evidence: [late("s"), hook("p1", "t")], result: "s", outcome: "fails" },
    { name: "hook S, late result T, result S", turn: 1, evidence: [hook("p1", "s"), late("t")], result: "s", outcome: "fails" },
    { name: "known S, late result S, hook S, result S", turn: 2, evidence: [late("s"), hook("p2", "s")], result: "s", outcome: "completes" },
    { name: "known S, late result T, result T", turn: 2, evidence: [late("t")], result: "t", outcome: "fails" },
  ];

  it.each(ROWS)("wrapper turn $turn: $name -> $outcome", async ({ turn, evidence, result, outcome }) => {
    const rig = makeRig(async function* (c) {
      let endsBefore = 0;
      if (turn === 2) {
        yield* firstTurn(c);
        await c.rig.host.send("second");
        endsBefore = c.rig.ends.length;
        await c.input.next();
      } else {
        await c.input.next();
      }
      const text = turn === 2 ? "second" : "launch";
      let index = turn === 2 ? 1 : 0;
      for (const item of evidence) {
        if (item.at === "hook") await prompt(c, item.id, text, { session_id: item.session });
        else if (item.at === "init") yield initFrame(item.session);
        else if (item.at === "frame") yield rootFrame(item.session);
        else if (item.at === "child") yield childFrame(item.session);
        else yield res(index++, { session_id: item.session, uuid: `late-${index}`, origin: { kind: "task-notification" } });
      }
      yield res(index, { session_id: result });
      c.rig.obs.ends = c.rig.ends.length - endsBefore;
      c.rig.obs.freezes = c.rig.freezes.length;
    });
    await play(rig);
    expect(rig.obs).toEqual(outcome === "completes" ? { ends: 1, freezes: 0 } : { ends: 0, freezes: 1 });
  });

  it.each([
    { name: "hook S, init S, result S", init: "s", hookSession: "s", result: "s", outcome: "completes" },
    { name: "hook S, init T, result T", init: "t", hookSession: "s", result: "t", outcome: "fails" },
    { name: "hook S, init T, result S", init: "t", hookSession: "s", result: "s", outcome: "fails" },
  ])("notification turn (S known): $name -> $outcome", async ({ init: initSession, hookSession, result, outcome }) => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c, { background: true });
      yield taskNotification();
      await prompt(c, "N", NOTE_TEXT(), { session_id: hookSession });
      if (initSession !== "s") yield initFrame(initSession);
      yield res(1, { session_id: result, origin: { kind: "task-notification" } });
      c.rig.obs.notificationEnds = c.rig.ends.filter(({ token }) => token === c.rig.starts[1]?.token).length;
      c.rig.obs.freezes = c.rig.freezes.length;
    });
    await play(rig);
    expect(rig.starts.map(({ kind }) => kind)).toEqual([undefined, "sdk_notification"]);
    expect(rig.obs).toEqual(outcome === "completes" ? { notificationEnds: 1, freezes: 0 } : { notificationEnds: 0, freezes: 1 });
  });

  it.each([
    { name: "hook S, result S", hookSession: "s", frameSession: undefined, result: "s", outcome: "drains" },
    { name: "hook T, result T", hookSession: "t", frameSession: undefined, result: "t", outcome: "fails" },
    { name: "hook T, result S", hookSession: "t", frameSession: undefined, result: "s", outcome: "fails" },
    { name: "hook S, root frame S, result S", hookSession: "s", frameSession: "s", result: "s", outcome: "drains" },
    { name: "hook S, root frame T, result S", hookSession: "s", frameSession: "t", result: "s", outcome: "fails" },
    { name: "root frame S only, result S", hookSession: undefined, frameSession: "s", result: "s", outcome: "drains" },
    { name: "root frame T only, result T", hookSession: undefined, frameSession: "t", result: "t", outcome: "fails" },
  ])("foreign occupancy (S known): $name -> $outcome", async ({ hookSession, frameSession, result, outcome }) => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c);
      if (hookSession !== undefined) await prompt(c, "F", "hand-back report", { session_id: hookSession });
      else yield rootFrame(frameSession);
      // The interval is open by now; queue the next input behind it.
      await c.rig.host.send("second");
      const next = c.input.next();
      if (hookSession !== undefined && frameSession !== undefined) yield rootFrame(frameSession);
      yield res(1, { session_id: result });
      c.rig.obs.freezes = c.rig.freezes.length;
      c.rig.obs.pull = await pull(next);
    });
    await play(rig);
    expect(rig.obs).toEqual(outcome === "drains" ? { freezes: 0, pull: "turn" } : { freezes: 1, pull: "ended" });
  });
});

describe("origin mismatch at an admitted notification turn (issue #426 step 0b)", () => {
  it.each([
    { name: "no origin", origin: undefined },
    { name: "a peer origin", origin: { kind: "peer", senderTaskId: "child-a", handback: true } },
    { name: "a human origin", origin: { kind: "human" } },
  ])("stops admission with the owner's token and aborts the SDK without calling close(), for $name", async ({ origin }) => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c, { background: true });
      yield taskNotification();
      await prompt(c, "N", NOTE_TEXT());
      const close = vi.spyOn(c.rig.host, "close");
      await c.rig.host.send("queued");
      const next = c.input.next();
      yield res(1, origin === undefined ? {} : { origin });
      c.rig.obs.closeCalls = close.mock.calls.length;
      c.rig.obs.aborted = c.options.abortController?.signal.aborted ?? null;
      c.rig.obs.freezes = c.rig.freezes.length;
      c.rig.obs.notificationEnds = c.rig.ends.filter(({ token }) => token === c.rig.starts[1]?.token).length;
      c.rig.obs.errorState = c.rig.states.at(-1);
      c.rig.obs.pull = await pull(next);
    });
    await play(rig);
    expect(rig.starts.map(({ kind }) => kind)).toEqual([undefined, "sdk_notification"]);
    expect(rig.obs).toEqual({
      closeCalls: 0, aborted: true, freezes: 1, notificationEnds: 0, errorState: "error", pull: "ended",
    });
    expect(rig.freezes).toEqual([rig.starts[1]!.token]);
    expect(rig.warnings.some((line) => line.includes("lacks task-notification ownership"))).toBe(true);
  });

  it("negative control: a task-notification origin still completes the notification turn", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c, { background: true });
      yield taskNotification();
      await prompt(c, "N", NOTE_TEXT());
      yield res(1, { origin: { kind: "task-notification" } });
      c.rig.obs.freezes = c.rig.freezes.length;
      c.rig.obs.notificationEnds = c.rig.ends.filter(({ token }) => token === c.rig.starts[1]?.token).length;
    });
    await play(rig);
    expect(rig.obs).toEqual({ freezes: 0, notificationEnds: 1 });
  });
});

/** Admits a notification turn and ends it with a result that lacks
 * task-notification ownership: an admission fail-stop from the result path. */
async function* admissionFailStop(c: Ctx): AsyncGenerator<SDKMessage, void> {
  yield* firstTurn(c, { background: true });
  yield taskNotification();
  await prompt(c, "N", NOTE_TEXT());
  yield res(1);
}

const abortedNow = (c: Ctx): boolean | null => c.options.abortController?.signal.aborted ?? null;

// Which fail-stops abort the SDK (issue #1188): admission and receipt-timeout
// fail-stops do, so a background task cannot keep the CLI alive; the watchdog
// fail-stop does not, because the operator recovers it.
describe("fail-stop abort scope (issue #1188)", () => {
  it("leaves the SDK running after a watchdog fail-stop", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c, { background: true });
      c.rig.obs.failStopped = c.rig.host.failStopForWatchdogAttributionUnknown();
      c.rig.obs.aborted = abortedNow(c);
      c.rig.obs.state = c.rig.states.at(-1);
    });
    await play(rig);
    expect(rig.obs).toEqual({ failStopped: true, aborted: false, state: "error" });
  });

  it("swallows the SDK's AbortError after an admission fail-stop aborted it", async () => {
    const rig = makeRig(async function* (c) {
      yield* admissionFailStop(c);
      c.rig.obs.aborted = abortedNow(c);
      throw new AbortError("Operation aborted");
    });
    await play(rig);
    expect(rig.obs).toEqual({ aborted: true });
    expect(rig.freezes).toHaveLength(1);
  });

  it("propagates an AbortError after a watchdog fail-stop, which does not abort", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c);
      c.rig.host.failStopForWatchdogAttributionUnknown();
      throw new AbortError("Operation aborted");
    });
    await expect(play(rig)).rejects.toBeInstanceOf(AbortError);
  });

  it("propagates a non-abort fault after an admission fail-stop", async () => {
    const rig = makeRig(async function* (c) {
      yield* admissionFailStop(c);
      throw new Error("transport exploded");
    });
    await expect(play(rig)).rejects.toThrow("transport exploded");
  });

  it("keeps a close() after the admission fail-stop harmless", async () => {
    const rig = makeRig(async function* (c) {
      yield* admissionFailStop(c);
      c.rig.obs.abortedByFailStop = abortedNow(c);
      await c.rig.host.close();
      c.rig.obs.aborted = abortedNow(c);
    });
    await play(rig);
    expect(rig.obs).toEqual({ abortedByFailStop: true, aborted: true });
    expect(rig.freezes).toHaveLength(1);
  });

  it("keeps the abort when the admission fail-stop follows close()", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c, { background: true });
      yield taskNotification();
      await prompt(c, "N", NOTE_TEXT());
      void c.rig.host.close();
      c.rig.obs.abortedByClose = abortedNow(c);
      yield res(1);
      c.rig.obs.freezes = c.rig.freezes.length;
      c.rig.obs.aborted = abortedNow(c);
    });
    await play(rig);
    expect(rig.obs).toEqual({ abortedByClose: true, freezes: 1, aborted: true });
  });

  it("still ends as stream_eof when the fail-stop comes from the stream end", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c);
      await prompt(c, "F", "hand-back report");
    });
    await play(rig);
    expect(rig.hostEnds).toEqual(["stream_eof"]);
    expect(rig.freezes).toHaveLength(1);
    expect(rig.warnings.some((line) => line.includes("SDK stream ended under a foreign root interval"))).toBe(true);
  });
});

// issue #1258 C1: for content with two or more text blocks the CLI gives
// UserPromptSubmit their newline join, trimmed. The hook prompts here are
// written out from that measured rendering. No notification candidates exist,
// so, as with native continuations, text identity alone decides ownership.
describe("wrapper inputs with text attachments", () => {
  beforeEach(() => { setDefaultImageDownsizer({ fit: async (bytes, mime) => ({ bytes, mime }) }); });
  afterEach(() => { setDefaultImageDownsizer(new SharpImageDownsizer()); });
  type File = [filename: string, mime: string, body: Uint8Array];
  const textFile = (filename: string, body: string): File => [filename, "text/plain", new TextEncoder().encode(body)];
  const boundNow = async (c: Ctx, id: string) =>
    (await Promise.race([c.rig.host.resolveToolOrigin(id), new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 50))])) !== undefined;
  /** After the launch turn, sends `instruction` with `files`, fires `hook` for it as p2 and a send call from p2. */
  const attachedRig = (instruction: string, files: File[], hook: string, during?: (c: Ctx) => Promise<void>) =>
    makeRig(async function* (c) {
      yield* firstTurn(c);
      files.forEach(([filename, mime, body], i) => {
        c.rig.host.attachOpen({ upload_id: `u${i}`, filename, mime, size: body.byteLength, chunks: 1 });
        c.rig.host.attachChunk(buildChunkPayload(`u${i}`, 0, body));
        c.rig.host.attachClose(`u${i}`);
      });
      await c.rig.host.send(instruction, files.length ? files.map((_file, i) => `u${i}`) : undefined);
      c.rig.obs.content = (await c.input.next()).value?.message.content;
      await prompt(c, "p2", hook);
      await sendTool(c, "p2", "call");
      c.rig.obs.bound = await boundNow(c, "call");
      await during?.(c);
      yield res(1);
    });

  it.each([
    { name: "a text file and an instruction", instruction: "INSTR-1258 read it", files: [textFile("a.txt", "A")],
      hook: "[file: a.txt]\nA\nINSTR-1258 read it" },
    { name: "two text files and an instruction ending in spaces", instruction: "INSTR-1258 read it  ",
      files: [textFile("a.txt", "A"), textFile("b.txt", "B")], hook: "[file: a.txt]\nA\n[file: b.txt]\nB\nINSTR-1258 read it" },
  ])("owns the rendered hook of $name and binds its send", async ({ instruction, files, hook }) => {
    const rig = attachedRig(instruction, files, hook);
    await play(rig);
    expect(rig.obs.content).toEqual([...files.map(([filename, , body]) =>
      ({ type: "text", text: `[file: ${filename}]\n${new TextDecoder().decode(body)}` })), { type: "text", text: instruction }]);
    expect(rig.obs.bound).toBe(true);
    expect(rig.freezes).toEqual([]);
    expect(rig.ends).toHaveLength(2);
  });

  it.each([
    ["a task notification", NOTE_TEXT()],
    ["a recorded peer hand-back hook", recordedPeer.hook],
    ["the hand-back content", recordedPeer.row.message.content],
    ["the rendering one character short", "[file: a.txt]\nA\nINSTR-1258 read it".slice(0, -1)],
  ])("gives no owner to %s during that turn and keeps the ambiguity stop", async (_name, foreign) => {
    const rig = attachedRig("INSTR-1258 read it", [textFile("a.txt", "A")], "[file: a.txt]\nA\nINSTR-1258 read it", async c => {
      await prompt(c, "F", foreign);
      await sendTool(c, "F", "call-f");
      c.rig.obs.foreignBound = await boundNow(c, "call-f");
    });
    await play(rig);
    expect(rig.obs).toMatchObject({ bound: true, foreignBound: false });
    expect(rig.freezes).toHaveLength(1);
  });

  it.each([
    { name: "the exact string", hook: "  hello 1258  \n", owned: true },
    { name: "the trimmed string", hook: "hello 1258", owned: false },
  ])("matches a string input with edge whitespace only byte for byte: $name", async ({ hook, owned }) => {
    const rig = attachedRig("  hello 1258  \n", [], hook);
    await play(rig);
    expect(rig.obs.bound).toBe(owned);
    expect(rig.freezes).toHaveLength(owned ? 0 : 1);
  });

  const png: File = ["a.png", "image/png", new Uint8Array([1, 2, 3])];
  const spaced = "  hello 1258  \n";
  it.each([
    { name: "one exact file block among two", body: "", files: [textFile("a.txt", "A")], hook: "[file: a.txt]\nA", owned: true },
    { name: "exact single text block", body: spaced, files: [png], hook: spaced, owned: true },
    { name: "trimmed single text block", body: spaced, files: [png], hook: spaced.trim(), owned: false },
    { name: "an image only, empty hook", body: "", files: [png], hook: "", owned: false },
  ])("keeps the per-block rule for $name", async ({ body, files, hook, owned }) => {
    const rig = attachedRig(body, files, hook);
    await play(rig);
    expect(rig.obs.bound).toBe(owned);
    expect(rig.freezes).toHaveLength(owned ? 0 : 1);
  });
});

// issue #971: receive_held_input takes reply authority from its turn, so it is
// bound through the prompt owner exactly like send_to_agent, never by
// observing its tool_use block.
describe("receive_held_input origin binding", () => {
  const boundSoon = async (c: Ctx, id: string) =>
    (await Promise.race([c.rig.host.resolveToolOrigin(id), new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 50))])) !== undefined;
  const receiveTool = (c: Ctx, promptId: string, toolUseId: string): Promise<unknown> =>
    fire(c, "PreToolUse", { prompt_id: promptId, tool_name: RECEIVE_HELD_INPUT_TOOL_FQN, tool_use_id: toolUseId }, toolUseId);
  const toolUse = (name: string, id: string): SDKMessage =>
    msg({ type: "assistant", session_id: S, parent_tool_use_id: null, message: { content: [{ type: "tool_use", id, name, input: {} }] } });

  it("binds a call from the owning prompt", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c);
      await c.rig.host.send("INSTR-971");
      await c.input.next();
      await prompt(c, "p2", "INSTR-971");
      await receiveTool(c, "p2", "receive");
      c.rig.obs.bound = await boundSoon(c, "receive");
      yield res(1);
    });
    await play(rig);
    expect(rig.obs.bound).toBe(true);
  });

  it("does not bind a call by observing its tool_use block", async () => {
    const rig = makeRig(async function* (c) {
      yield* firstTurn(c);
      await c.rig.host.send("INSTR-971");
      await c.input.next();
      await prompt(c, "p2", "INSTR-971");
      yield toolUse(RECEIVE_HELD_INPUT_TOOL_FQN, "observed-receive");
      yield toolUse("mcp__kaoiro__whoami", "observed-whoami");
      c.rig.obs.receive = await boundSoon(c, "observed-receive");
      c.rig.obs.whoami = await boundSoon(c, "observed-whoami");
      yield res(1);
    });
    await play(rig);
    expect(rig.obs).toMatchObject({ receive: false, whoami: true });
  });
});
