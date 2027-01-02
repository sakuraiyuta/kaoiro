import "../../../scripts/test/fixtures/test-isolation.mjs";
// issue #2246: an idle start repeats a usage read that brought no current window.
import { OperatorAnswers } from "@kaoiro/agent-common";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentHost, type AgentHostOptions } from "../src/host.js";
import type { ProbeOutcome } from "../src/probe-client.js";

const MIN = 60_000, DAY = 24 * 60 * MIN;
const config = { agent_id: "t", persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P", server_url: "ws://localhost:4000/wrapper" };
const ended = { ok: true, elapsed_ms: 1, retired: true } as const;
const gap = (usage_gap: ProbeOutcome["usage_gap"]) => ({ ...ended, usage_gap }) as ProbeOutcome;
const week = (utilization: number | null, resets_at: string | null = null): ProbeOutcome =>
  ({ ...ended, rate_limits: { seven_day: { utilization, resets_at } } });
const at = (ms: number) => new Date(Date.now() + ms).toISOString();

function rig(outcomes: ProbeOutcome[], options: Partial<AgentHostOptions> = {}) {
  const starts: number[] = [], lines: string[] = [];
  const host = new AgentHost(config, { onState: () => {}, warn: (line) => { lines.push(line); },
    probeFn: async () => {
      starts.push(Date.now());
      return outcomes[Math.min(starts.length, outcomes.length) - 1]!;
    }, ...options });
  return { host, starts, lines, limits: () => host.statusSnapshot().rate_limits,
    gaps: () => starts.slice(1).map((time, i) => (time - starts[i]!) / MIN) };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const failed: ProbeOutcome = { ok: false, elapsed_ms: 1, retired: true,
  reason: "cli_error", detail: "MARKER", models: [] };
it.each([
  [0, [6, 20], [gap("timeout"), gap("no_data"), gap("timeout")], ["timeout", "no_data", "timeout"]],
  [0.5, [6.6, 22], [gap("no_data"), failed, gap("error")], ["no_data", "cli_error", "error"]],
  [1, [7.2, 24], [gap("no_window"), ended, gap("no_data")], ["no_window", "invalid_output", "no_data"]],
])("three reads in all, 6 and 20 minutes apart, whatever fails (random %s)", async (random, gaps, outcomes, words) => {
  vi.spyOn(Math, "random").mockReturnValue(random);
  const f = rig(outcomes as ProbeOutcome[]);
  await f.host.probeRateLimits();
  await vi.advanceTimersByTimeAsync(DAY);
  expect(f.gaps()).toEqual(gaps);
  expect(f.limits()).toBeUndefined();
  expect(f.lines).toEqual([
    `claude-code: startup usage read failed (${words[0]}), 1 of 3, next in ${gaps[0]!.toFixed(1)} min`,
    `claude-code: startup usage read failed (${words[1]}), 2 of 3, next in ${gaps[1]!.toFixed(1)} min`,
    `claude-code: startup usage read failed (${words[2]}), 3 of 3, none before the first turn`]);
});

it("publishes the value of the second read without a turn, also when the log fails", async () => {
  const queryFn = vi.fn();
  const f = rig([gap("no_data"), week(0)], { queryFn: queryFn as never,
    warn: () => { throw new Error("EPIPE"); } });
  await f.host.probeRateLimits();
  await vi.advanceTimersByTimeAsync(DAY);
  expect(f.limits()).toEqual({ seven_day: { utilization: 0 } });
  expect(f.starts).toHaveLength(2);
  expect(queryFn).not.toHaveBeenCalled();
});

it("takes the catalog and the commands from the first read only", async () => {
  const read = (name: string): ProbeOutcome => ({ ...gap("no_data"), commands: [name],
    models: [{ value: name, display_name: name }] });
  const f = rig([read("first"), read("later")]);
  await f.host.probeRateLimits();
  await vi.advanceTimersByTimeAsync(DAY);
  expect(f.starts).toHaveLength(3);
  expect(f.host.statusExtSnapshot()).toMatchObject({ models: [{ value: "first" }], slash_commands: ["first"] });
});

it.each([
  ["a true zero", () => week(0), 1, []],
  ["a current window", () => week(5, at(DAY * 9)), 1, []],
  ["only an ended window", () => week(5, at(-MIN)), 3, ["(no_window), 1"]],
  ["a window without a share", () => week(null, at(DAY * 9)), 3, ["(no_window), 1"]],
  ["an explicit no", () => gap("not_offered"), 1, ["startup usage not offered"]],
  ["an end that was not seen", () => ({ ...gap("timeout"), retired: undefined }) as never, 1,
    ["(timeout, end not seen), 1 of 3, none before the first turn"]],
])("%s", async (_name, outcome, starts, lines) => {
  const f = rig([outcome()]);
  await f.host.probeRateLimits();
  await vi.advanceTimersByTimeAsync(DAY);
  expect(f.starts).toHaveLength(starts);
  expect(f.lines.length).toBe(lines.length * starts);
  for (const line of lines) expect(f.lines[0]).toContain(line);
});

it.each(["five_hour", "seven_day", "seven_day_fable"])("%s is taken from one read, never from two", async (key) => {
  const read = (utilization: number | null, resets_at: string | null) => ({ ...ended,
    rate_limits: key !== "seven_day_fable" ? { [key]: { utilization, resets_at } }
      : { model_scoped: [{ display_name: "Fable", utilization, resets_at }] } }) as ProbeOutcome;
  const reset = at(DAY), resets_at = Math.floor(Date.parse(reset) / 1000);
  const old = read(80, at(-MIN)), last = read(7, at(DAY * 9));
  for (const [second, shown, starts] of [
    [read(null, reset), { resets_at }, 3],
    [read(0, null), { utilization: 0 }, 2],
    [read(0, reset), { utilization: 0, resets_at }, 2],
  ] as const) {
    const f = rig([old, second, last]);
    await f.host.probeRateLimits();
    await vi.advanceTimersByTimeAsync(8 * MIN);
    expect(f.limits()).toEqual({ [key]: shown });
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(f.starts).toHaveLength(starts);
    if (starts === 3) expect(f.limits()).toMatchObject({ [key]: { utilization: 0.07 } });
  }
});

type Rig = ReturnType<typeof rig>;
const ends: [string, (f: Rig) => unknown][] = [
  ["a message", (f) => f.host.send("x")],
  ["close", (f) => { void f.host.close(); }],
  ["an aborted probe", (f) => { void f.host.settleProbes(); }],
  // A timely answer enters the queue past the ordinary entry.
  ["an answer", (f) => { void f.host.run().catch(() => {}); return vi.advanceTimersByTimeAsync(1); }],
];
function answering(): Partial<AgentHostOptions> {
  const question = { id: "ed9db22f-1413-43ad-b11d-fb9ed8c5a111", state: "answered",
    delivery: "handed_over", content: { decision: "Which?" }, answer: { option: null, comment: "A" } };
  const answerSlot = new OperatorAnswers({ operatorQuestionsAvailable: () => true,
    requestOperatorQuestion: async () => ({ ok: true, value: { question } }),
  }, () => {}, () => false);
  answerSlot.notice();
  return { answerSlot, deferQueryUntilFirstInput: true,
    // Never ends: the end of a stream would stop the reads by itself.
    queryFn: () => (async function* () { await new Promise(() => {}); })() as never };
}

it.each(ends.flatMap(([name, end]) => [false, true].map((late) => [name, late, end] as const)))(
  "%s clears the armed timer (and refuses one that fires all the same: %s)",
  async (name, late, end) => {
    const set = vi.spyOn(globalThis, "setTimeout"), clear = vi.spyOn(globalThis, "clearTimeout");
    const f = rig([gap("no_data")], name === "an answer" ? answering() : {});
    await f.host.probeRateLimits();
    const armed = set.mock.results.at(-1)!.value;
    if (late) clear.mockImplementation(() => {});
    await end(f);
    expect(clear).toHaveBeenCalledWith(armed);
    await vi.advanceTimersByTimeAsync(DAY);
    expect(f.starts).toHaveLength(1);
    void f.host.close();
  });

it.each(ends.slice(0, 3))("%s during a read leaves it the last one", async (_name, end) => {
  let settle!: (outcome: ProbeOutcome) => void;
  const f = rig([], { probeFn: () => { f.starts.push(0);
    return new Promise((resolve) => { settle = resolve; }); } });
  const reading = f.host.probeRateLimits();
  end(f);
  settle(gap("no_data"));
  await reading;
  await vi.advanceTimersByTimeAsync(DAY);
  expect(f.starts).toHaveLength(1);
  expect(f.lines).toEqual([]);
});

it("sixteen cold starts at once make 48 reads at most, spread and never within 300 s", async () => {
  let seed = 1;
  vi.spyOn(Math, "random").mockImplementation(() => (seed = (seed * 16807) % 2147483647) / 2147483647);
  const rigs = Array.from({ length: 16 }, () => rig([gap("no_data")]));
  await Promise.all(rigs.map((f) => f.host.probeRateLimits()));
  expect(rigs.flatMap((f) => f.starts)).toHaveLength(16);
  await vi.advanceTimersByTimeAsync(DAY);
  expect(rigs.flatMap((f) => f.starts)).toHaveLength(48);
  for (const f of rigs) for (const wait of f.gaps()) expect(wait).toBeGreaterThanOrEqual(5);
  for (const round of [1, 2]) expect(new Set(rigs.map((f) => f.starts[round])).size).toBe(16);
});
