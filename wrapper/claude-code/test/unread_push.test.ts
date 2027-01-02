import "../../../scripts/test/fixtures/test-isolation.mjs";
// issue #2289: an operator instruction that the CLI ends without reading is reported once.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Envelope, OperatorAnswer, OperatorAnswers, WrapperConfig } from "@kaoiro/agent-common";
import { DeliveryPolicyController } from "@kaoiro/wrapper-core";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatOperatorFoldText } from "../src/fold_text.js";
import { AgentHost } from "../src/host.js";

const broken = vi.hoisted(() => ({ close: false }));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, closeSync: (fd: number) => { fs.closeSync(fd); if (broken.close) throw new Error("close"); } };
});
const config: WrapperConfig = { agent_id: "test.agent", persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P",
  server_url: "ws://localhost:4000/wrapper" };
const TS = "2027-01-03T00:00:00.000Z";
let dir: string, path: string;
beforeEach(() => {
  broken.close = false;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  dir = mkdtempSync(join(tmpdir(), "kaoiro-2289-")); path = join(dir, "s.jsonl"); writeFileSync(path, `${JSON.stringify({ type: "user" })}\n`);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

/** A synthetic SDK that reads input eagerly, as the CLI does, with one live turn. */
async function open({ launched = true, answerSlot, failing = false }: { launched?: boolean; answerSlot?: OperatorAnswers; failing?: boolean } = {}) {
  const frames: SDKMessage[] = [], logs: Envelope[] = [], inputs: string[] = [], order: string[] = [];
  const isNotice = ({ type, payload }: Envelope) => type === "result" && payload.is_error === true;
  let wake = (): void => {}, hooks!: NonNullable<Options["hooks"]>, index = 0, over = false, broke: Error | undefined, id = "";
  const policy = new DeliveryPolicyController(), joined = policy.beginJoin(); policy.acceptJoin({}, joined);
  const host = new AgentHost(config, {
    onState: () => {}, warn: () => { if (failing) throw new Error("warn"); }, nativeContinuations: true, deliveryPolicy: policy, onLog: envelope => {
      logs.push(envelope);
      if (isNotice(envelope)) { order.push("notice"); if (failing) throw new Error("log"); }
    },
    onTurnEnd: ({ cancellation }) => { if (cancellation?.started === false) order.push("cancelled"); },
    onHostEnd: ({ kind }) => order.push(kind), ...(answerSlot ? { answerSlot } : {}),
    queryFn: (({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
      hooks = options.hooks!;
      void (async () => { for await (const input of prompt) inputs.push(input.message.content as string); })();
      return Object.assign((async function* () {
        for (;;) {
          while (frames.length > 0) yield frames.shift()!;
          if (broke) throw broke;
          if (over) return;
          await new Promise<void>(resolve => { wake = resolve; });
        }
      })(), { interrupt: async () => {}, supportedModels: async () => [] }) as unknown as Query;
    }) as never,
  });
  const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  const frame = async (shape: Record<string, unknown>) => { frames.push({ session_id: "s", ...shape } as unknown as SDKMessage); wake(); await settle(); };
  const hook = (prompt_id: string, prompt: string, extra = {}) => hooks.UserPromptSubmit!.at(-1)!.hooks[0]!({ hook_event_name: "UserPromptSubmit",
    session_id: "s", transcript_path: path, prompt_id, prompt, ...extra } as never, undefined, { signal: new AbortController().signal });
  const running = host.run("launch");
  await settle(); if (launched) await hook("p1", "launch"); await frame({ type: "system", subtype: "init" });
  const text = () => formatOperatorFoldText(id, "change");
  return { host, inputs, order, payloads: () => logs.filter(isNotice).map(x => x.payload),
    crash: (error: Error) => { broke = error; wake(); return running; }, settle, frame, hook, text, id: () => id,
    push: async (before = (_: string): void => {}, operatorInput = true) => {
      const out = host.pushLiveInput({ kind: "fold", text: x => { id = x; before(text()); return text(); }, envelopes: [], conversationIds: [], operatorInput });
      expect(out.kind).toBe("pushed"); await settle();
    },
    send: async (value: string, source: "operator" | "peer" | "synthetic" = "operator") => { void host.send(value, undefined, [], undefined, { source }); await settle(); },
    result: () => frame({ type: "result", subtype: "success", result: "ok", result_index: index++ }),
    end: async () => {
      over = true; wake(); await running; host.close();
      expect(order.at(-1)).toBe("stream_eof");
      return logs.filter(isNotice).map(x => x.payload.error_summary);
    } };
}
const row = (value: unknown, space?: number) => appendFileSync(path, `${JSON.stringify(value, null, space).replaceAll("\n", " ")}\n`);
const folded = (prompt: string) => ({ type: "attachment", timestamp: TS, attachment: { type: "queued_command", commandMode: "prompt", prompt } });
const user = (content: unknown) => ({ type: "user", message: { role: "user", content } });
const notice = (what: string) => [`The agent process ended, and ${what} you sent may not have reached the model. ` +
  "Check the last reply, and send it again if it still applies."];

describe("a pushed instruction at the end of the CLI", () => {
  type Rig = Awaited<ReturnType<typeof open>>;
  const ONE = "an instruction";
  it.each<[string, string | null, (rig: Rig) => unknown]>([
    ["no row", ONE, () => {}],
    ["a queue row only", ONE, rig => row({ type: "queue-operation", operation: "enqueue", content: rig.text() })],
    ["a queue row with spaces", ONE, rig => row({ type: "queue-operation", operation: "enqueue", content: rig.text() }, 1)],
    ["a quotation in a tool result", ONE, rig => row(user([{ type: "tool_result", tool_use_id: "t", content: rig.text() }]))],
    ["a quotation in a prompt", ONE, rig => row(user(`see ${rig.text()}`))],
    ["a cut row", ONE, rig => appendFileSync(path, JSON.stringify(folded(rig.text())).slice(0, -3))],
    ["a shorter file", ONE, rig => { truncateSync(path, 0); row(folded(rig.text())); truncateSync(path, 5); }],
    ["a missing file", ONE, () => rmSync(path)],
    ["a pipe that nobody writes", ONE, () => { rmSync(path); execFileSync("mkfifo", [path]); }],
    ["a failing close", ONE, rig => { broken.close = true; row(folded(rig.text())); }],
    ["the hook of a child", ONE, rig => rig.hook("p1", rig.text(), { agent_id: "child" })],
    ["the hook of another session", ONE, rig => rig.hook("p1", rig.text(), { session_id: "other" })],
    ["an attachment row", null, rig => row(folded(rig.text()))],
    ["an attachment row after a broken one", null, rig => { appendFileSync(path, `{"${rig.id()}\n`); row(folded(rig.text())); }],
    ["a user row", null, rig => row(user([{ type: "text", text: rig.text() }]))],
    ["a fold hook", null, rig => rig.hook("p1", rig.text())],
    ["a root hook", null, async rig => { await rig.result(); await rig.hook("p2", rig.text()); }],
  ])("%s -> %s", async (_name, expected, act) => {
    const rig = await open();
    await rig.push(); await act(rig);
    expect(await rig.end()).toEqual(expected === null ? [] : notice(expected));
  });
  it("does not take a row from before the push", async () => {
    const rig = await open(); await rig.push(text => row(folded(text)));
    expect(await rig.end()).toEqual(notice(ONE));
  });
  it.each([{ session_id: "other" }, { agent_id: "child" }])("looks in the transcript of the owner after the hook of %o", async other => {
    const rig = await open();
    await rig.hook("p1", "else", { transcript_path: `${path}.other`, ...other });
    await rig.push(); row(folded(rig.text()));
    expect(await rig.end()).toEqual([]);
  });
  it("looks in the transcript of a turn that a resume note started", async () => {
    const rig = await open({ launched: false });
    rig.host.reserveResume("again");
    await rig.frame({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 1 } });
    await rig.result(); await rig.hook("n", rig.inputs.at(-1)!);
    await rig.push(); row(folded(rig.text()));
    expect(await rig.end()).toEqual([]);
  });
  it("does not count a push that no operator wrote", async () => {
    const rig = await open(); await rig.push(undefined, false);
    expect(await rig.end()).toEqual([]);
  });
});

describe("a queued instruction at the end of the CLI", () => {
  it.each(["stream end", "close", "fail-stop, then close"])("is counted once with the push (%s)", async how => {
    const rig = await open();
    await rig.push(); await rig.send("X"); await rig.send("peer", "peer"); await rig.send("own", "synthetic");
    if (how.startsWith("fail")) rig.host.failStopForWatchdogAttributionUnknown();
    if (how.endsWith("close")) rig.host.close();
    expect(await rig.end()).toEqual(notice("2 instructions"));
  });
  it.each([false, true])("does not disturb the cleanup (sending the notice fails: %s)", async failing => {
    for (const crash of [false, true]) {
      const rig = await open({ failing });
      await rig.push(); await rig.send("X");
      if (crash) await expect(rig.crash(new Error("stream"))).rejects.toThrow("stream");
      else await rig.end();
      expect(rig.order).toEqual(["notice", "cancelled", "stream_eof"]);
      expect(rig.payloads()).toEqual([{ is_error: true, error_summary: notice("2 instructions")[0] }]);
    }
  });
  it("is not counted when it answers a question", async () => {
    let late!: (answer: OperatorAnswer) => void, wanted = true;
    const rig = await open({ answerSlot: { wanted: () => wanted, close: () => {}, accepted: () => {},
      claim: async (use: typeof late) => { late = use; wanted = false; return null; } } as unknown as OperatorAnswers });
    await rig.result(); await rig.send("own", "synthetic");
    late({ id: "q", text: "answer" } as OperatorAnswer);
    expect(rig.inputs).toEqual(["launch", "own"]);
    expect(await rig.end()).toEqual([]);
  });
  it("is counted when a close ends the wait for a notification turn", async () => {
    const rig = await open();
    const task = { task_id: "a", run_id: "r", tool_use_id: "t" };
    await rig.frame({ type: "system", subtype: "task_started", ...task, task_type: "local_bash", is_backgrounded: true, description: "a" });
    await rig.frame({ type: "system", subtype: "task_notification", ...task, status: "completed", output_file: "/tmp/a", summary: "a" });
    await rig.send("X"); await rig.result(); await rig.settle(1);
    rig.host.close(); await rig.settle();
    expect(await rig.end()).toEqual(notice("an instruction"));
  });
});
