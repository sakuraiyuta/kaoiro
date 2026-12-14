import "../../../scripts/test/fixtures/test-isolation.mjs";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { cliAppFixture } from "./fixtures/cli_app_server.js";

const SHORT = 300_000;
const LONG = 600_000;
type Fixture = Awaited<ReturnType<typeof cliAppFixture>>;

function fixture(options: Parameters<typeof cliAppFixture>[3] = {}) {
  return cliAppFixture(false, "app-server", "legacy", {
    inactivityMs: LONG, ...options,
  });
}

function delay(f: Fixture, ms: number | undefined) {
  return vi.waitFor(() => expect(f.clock.nextDelay).toBe(ms));
}

function item(
  f: Fixture, method: "started" | "completed", id: string, type: string,
  turnId = "turn-1",
) {
  f.send({ method: `item/${method}`, params: {
    threadId: "thread", turnId, item: {
      id, type, ...(type === "commandExecution" ? {
        command: "sleep 330",
        status: method === "started" ? "inProgress" : "completed",
      } : {}),
    },
  } });
}

async function starts(f: Fixture, ms = SHORT) {
  await f.inbound(1, "first");
  await delay(f, ms);
}

it("interrupts a silent model at five minutes after acknowledged progress", async () => {
  const f = await fixture({ turnStart: () => "hold" });
  try {
    await starts(f, LONG);
    f.clock.advance(20_000);
    f.acknowledgeStart();
    await delay(f, SHORT);
    f.clock.advance(25_000);
    item(f, "started", "reasoning", "reasoning");
    await delay(f, SHORT);
    f.clock.advance(SHORT - 1);
    expect(f.interrupts()).toHaveLength(0);
    f.clock.advance(1);
    await vi.waitFor(() => expect(f.interrupts()).toHaveLength(1));
    f.terminal("interrupted");
    await vi.waitFor(() => expect(f.envelopes("result")[0]?.payload)
      .toMatchObject({ error_subtype: "watchdog_interrupted" }));
    await vi.waitFor(() => expect(f.envelopes("inter_agent_message"))
      .toContainEqual(expect.objectContaining({
        payload: expect.objectContaining({
          conversation_id: "first", error: expect.objectContaining({
            code: "watchdog_interrupted",
          }),
        }),
      })));
  } finally { await f.close(); }
});

it.each([
  ["explicit override", LONG, 90_000, 90_000],
  ["capped override", 90_000, LONG, 90_000],
] as const)("uses the %s at the interrupt boundary", async (
  _label, inactivityMs, modelWaitMs, effective,
) => {
  const f = await fixture({ inactivityMs, modelWaitMs });
  try {
    await starts(f, effective);
    f.clock.advance(effective - 1);
    expect(f.interrupts()).toHaveLength(0);
    f.clock.advance(1);
    await vi.waitFor(() => expect(f.interrupts()).toHaveLength(1));
  } finally { await f.close(); }
});

it("logs a capped model-wait default as default", async () => {
  const stderr = vi.spyOn(process.stderr, "write");
  let f: Fixture | undefined;
  try {
    f = await fixture({ inactivityMs: 90_000 });
    const lines = stderr.mock.calls.map(([line]) => String(line));
    const settings = lines.find(line => line.includes(" codex behaviour: "));
    expect(settings).toContain("turn_watchdog_inactivity_ms=90000(config)");
    expect(settings).toContain("turn_watchdog_model_wait_ms=90000(default)");
  } finally {
    stderr.mockRestore();
    await f?.close();
  }
});

it("completes a command after five minutes with no progress frames", async () => {
  const f = await fixture();
  try {
    await starts(f);
    item(f, "started", "command", "commandExecution");
    await delay(f, LONG);
    f.clock.advance(SHORT + 30_000);
    expect(f.interrupts()).toHaveLength(0);
    item(f, "completed", "command", "commandExecution");
    await delay(f, SHORT);
    f.clock.advance(SHORT - 1);
    f.terminal();
    await vi.waitFor(() => expect(f.envelopes("result")[0]?.payload)
      .toMatchObject({ is_error: false }));
    expect(f.interrupts()).toHaveLength(0);
    await delay(f, undefined);
  } finally { await f.close(); }
});

it("caps a missing close at the long limit without duplicate progress", async () => {
  const f = await fixture();
  try {
    await starts(f);
    item(f, "started", "cmd", "commandExecution");
    await delay(f, LONG);
    f.clock.advance(LONG - 1);
    item(f, "started", "cmd", "commandExecution");
    await setImmediate();
    expect(f.clock.nextDelay).toBe(1);
    f.clock.advance(1);
    await vi.waitFor(() => expect(f.interrupts()).toHaveLength(1));
  } finally { await f.close(); }
});

it("protects overlapping unknown, compaction, and owned hook lifetimes", async () => {
  const f = await fixture();
  const hook = (method: "started" | "completed", id: string) => {
    f.send({ method: `hook/${method}`, params: {
      threadId: "thread", turnId: "turn-1", run: { id, executionMode: "sync" },
    } });
  };
  try {
    await starts(f);
    item(f, "completed", "missing", "futureTool");
    hook("started", "hook");
    await delay(f, LONG);
    f.clock.advance(10);
    hook("completed", "other");
    await setImmediate();
    expect(f.clock.nextDelay).toBe(LONG - 10);
    item(f, "started", "unknown", "futureTool");
    item(f, "started", "compact", "contextCompaction");
    hook("completed", "hook");
    item(f, "completed", "compact", "contextCompaction");
    await setImmediate();
    expect(f.clock.nextDelay).toBe(LONG);
    f.clock.advance(SHORT + 1);
    expect(f.interrupts()).toHaveLength(0);
    item(f, "completed", "unknown", "futureTool");
    await delay(f, SHORT);

    f.clock.advance(20);
    hook("started", "hook");
    hook("started", "other");
    await setImmediate();
    expect(f.clock.nextDelay).toBe(SHORT - 20);

    item(f, "started", "compact2", "contextCompaction");
    await delay(f, LONG);
    item(f, "completed", "compact2", "contextCompaction");
    await delay(f, SHORT);
    f.clock.advance(SHORT);
    await vi.waitFor(() => expect(f.interrupts()).toHaveLength(1));
  } finally { await f.close(); }
});

it("keeps a previous turn's items out of the next model wait", async () => {
  const f = await fixture();
  try {
    await starts(f);
    item(f, "started", "old", "commandExecution");
    await delay(f, LONG);
    f.terminal();
    await vi.waitFor(() => expect(f.envelopes("result")).toHaveLength(1));
    await f.inbound(2, "next");
    await delay(f, SHORT);
    f.clock.advance(SHORT - 1);
    item(f, "started", "late", "futureTool");
    await setImmediate();
    expect(f.clock.nextDelay).toBe(1);
    f.clock.advance(1);
    await vi.waitFor(() => expect(f.interrupts()).toHaveLength(1));
  } finally { await f.close(); }
});

it.each([false, true])("protects an operator question (open tool=%s)", async (
  toolOpen,
) => {
  const f = await fixture();
  let question: Promise<unknown> | undefined;
  try {
    await starts(f);
    if (toolOpen) {
      item(f, "started", "question-tool", "mcpToolCall");
      await delay(f, LONG);
    }
    question = f.tool("ask_user_question", { questions: [{
      question: "Choose", header: "Choice", multiSelect: false,
      options: [{ label: "A", description: "A" },
        { label: "B", description: "B" }],
    }] });
    void question.catch(() => {});
    await vi.waitFor(() => expect(f.envelopes("question_request")).toHaveLength(1));
    await delay(f, LONG);
    f.clock.advance(SHORT + 1);
    expect(f.interrupts()).toHaveLength(0);
    const payload = f.envelopes("question_request")[0]!.payload as {
      request_id: string;
    };
    f.wire.push("question_response", {
      request_id: payload.request_id, answers: { Choose: "A" },
    });
    await question;
    if (toolOpen) {
      expect(f.clock.nextDelay).toBe(LONG - SHORT - 1);
      item(f, "completed", "question-tool", "mcpToolCall");
    }
    await delay(f, SHORT);
    f.clock.advance(SHORT);
    await vi.waitFor(() => expect(f.interrupts()).toHaveLength(1));
  } finally {
    await f.close();
    await question?.catch(() => {});
  }
});
