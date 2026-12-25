import "./isolation.setup";
// @vitest-environment jsdom
// Issue #805: the list of what an agent is running now, through the real App,
// so that the table, the guard on the agent's connection and the list's own
// clock are the ones an operator gets.
import { mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "../src/lib/i18n/index.svelte";
import type { Envelope, KaoiroHandlers } from "../src/lib/protocol";

const captured = vi.hoisted(() => ({ handlers: null as KaoiroHandlers | null }));

vi.mock("../src/lib/protocol", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/protocol")>()),
  connectKaoiro: (_url: string, handlers: KaoiroHandlers) => {
    captured.handlers = handlers;
    return { disconnect: () => {}, notifyOnline: () => {}, getRestoreCwd: async () => null };
  },
  fetchPersonaManifest: async () => ({ kind: "unavailable" }),
  fetchAuthMethods: async () => ({ token: true, oauth: [] }),
}));

const App = (await import("../src/App.svelte")).default;
let component: object | null = null;
let h: KaoiroHandlers;
let sender = "a.one";

const state = (value: string, agent = sender): Envelope => ({
  version: "0", agent_id: agent, ts: new Date().toISOString(), type: "state_change",
  state: value, payload: {}, persona: { id: "p", name: "P", sprite_set: "p" },
});

/** Sends a task message stamped `ago` seconds before now. */
async function send(id: string, task_type: string, ago = 0, payload: object = {}): Promise<void> {
  h.onEnvelope({
    ...state("tool_running"), type: "task", ts: new Date(Date.now() - ago * 1000).toISOString(),
    payload: { kind: "started", agent_id: sender, task_id: id, task_type, status: "running", ...payload },
  });
  await tick();
}
const update = (id: string, type: string, duration_ms: unknown, payload: object = {}) =>
  send(id, type, 0, { kind: "updated", usage: { total_tokens: 1, tool_uses: 1, duration_ms }, ...payload });
const finish = (id: string, type: string) => send(id, type, 0, { kind: "completed", status: "completed" });

const pass = (seconds: number) => (vi.advanceTimersByTime(seconds * 1000), tick());
const list = () => document.querySelector<HTMLDetailsElement>(".running-tasks");
const rows = () => [...document.querySelectorAll(".running-tasks li")].map((row) =>
  [...row.children].map((part) => part.textContent!.trim()).join(" | "));

beforeEach(async () => {
  vi.stubGlobal("fetch", vi.fn(async () =>
    ({ ok: true, status: 200, json: async () => ({ ticket: "t-1" }) })));
  vi.stubGlobal("matchMedia", vi.fn(() =>
    ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  component = mount(App, { target: document.body });
  await vi.waitFor(() => expect(captured.handlers).not.toBeNull());
  h = captured.handlers!;
  h.onJoined?.();
  h.onSnapshot?.({ "a.one": state("tool_running"), "a.two": state("idle", "a.two") });
  h.onHosts?.([], false);
  h.onStatus("connected");
  await tick();
  // From here on, so that the list's own clock is the only faked interval.
  vi.useFakeTimers({ now: Date.parse("2026-12-26T03:00:00Z"), toFake: ["Date", "setInterval", "clearInterval"] });
  document.querySelector<HTMLButtonElement>("article.card button.open")!.click();
  await tick();
});

afterEach(async () => {
  if (component) await unmount(component);
  component = captured.handlers = null;
  sender = "a.one";
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("lists every kind with its own facts, oldest first, above the tabs", async () => {
  expect(list()).toBeNull();
  await send("w", "local_workflow", 60, { description: "two agents", workflow_name: "demo", last_tool_name: "child" });
  await send("b", "local_bash", 720, { description: "wait for CI", last_tool_name: "Bash" });
  await send("a", "local_agent", 180, { description: "review", subagent_type: "general-purpose", last_tool_name: "Bash" });
  await send("c", "local_agent", 30, { description: 5, subagent_type: null });
  await send("o", "constructor", 120, { subagent_type: "x", description: " \n" });

  expect(rows()).toEqual([
    "command | wait for CI | 12 分前",
    "subagent | review | general-purpose · 3 分前 · Bash",
    "その他 | (説明なし) | 2 分前",
    "workflow | two agents | demo · 1 分前",
    "subagent | (説明なし) | 30 秒前",
  ]);
  expect(list()!.open).toBe(true);
  expect(list()!.querySelector("summary")!.textContent).toBe("動いている物 (5)");
  expect(document.querySelector(".status-scroll")!.firstElementChild).toBe(list());

  setLocale("en");
  await tick();
  expect(list()!.querySelector("summary")!.textContent).toBe("Running now (5)");
  expect(rows()[2]).toBe("other | (no description) | 2 minutes ago");
});

it("holds a command back for ten seconds, and nothing else", async () => {
  await send("b", "local_bash");
  await send("a", "local_agent");
  await send("o", "monitor_ws");
  await pass(9);
  expect(rows()).toHaveLength(2);
  expect(rows().join()).not.toContain("command");
  await pass(1);
  expect(rows()).toHaveLength(3);
});

it("lists a command from a clock that runs ahead at once, and keeps it", async () => {
  await pass(3); // the list last read the time 3 s ago: this is not ahead
  await send("now", "local_bash");
  expect(rows()).toEqual([]);
  await send("ahead", "local_bash", -2);
  for (let second = 0; second < 6; second += 1) {
    expect(rows()).toHaveLength(1);
    await pass(1);
  }
  expect(rows()).toEqual(["command | (説明なし) | たった今"]);
});

it("keeps start and order through updates, and takes a second start as new", async () => {
  await send("first", "local_agent", 0.005, { description: "first" });
  await send("second", "local_agent", 0, { description: "second" });
  await pass(60);
  // Measured: the start read back from an update is a few ms early.
  await update("second", "local_agent", 60_009, { description: "second" });
  await update("first", "local_agent", "soon", { description: "first" });
  expect(rows()).toEqual(["subagent | first | 1 分前", "subagent | second | 1 分前"]);

  await send("first", "local_agent", 0, { description: "first" });
  expect(rows()).toEqual(["subagent | second | 1 分前", "subagent | first | たった今"]);
});

it.each([[-1, "たった今"], [null, "たった今"], [Infinity, "たった今"], [90_000, "1 分前"], [1e300, "—"]])(
  "reads the start back from a first update that ran for %s ms", async (ran, when) => {
    await update("a", "local_agent", ran);
    expect(rows()).toEqual([`subagent | (説明なし) | ${when}`]);
  });

it("shows housekeeping neither here nor on the ring, and a command only here", async () => {
  await send("h", "local_agent", 60, { skip_transcript: true });
  expect([list(), document.querySelector(".task-ring")]).toEqual([null, null]);
  await send("b", "local_bash", 60);
  expect([rows().length, document.querySelector(".task-ring")]).toEqual([1, null]);
  await send("a", "local_agent", 60, { skip_transcript: "false" }); // not the flag
  expect([rows().length, document.querySelectorAll(".task-ring").length]).toEqual([2, 1]);
});

it("shows a description as it is written", async () => {
  const description = '<img src="x"> **bold** `code`';
  await send("a", "local_agent", 0, { description });
  expect(rows()).toEqual([`subagent | ${description} | たった今`]);
  expect(list()!.querySelector("li :is(img, strong, code)")).toBeNull();
  expect(list()!.querySelector(".description")!.getAttribute("title")).toBe(description);
});

it("stays while the dashboard is cut off, and goes with the agent", async () => {
  await send("a", "local_agent");
  h.onStatus("disconnected");
  await tick();
  expect(rows()).toHaveLength(1);
  h.onEnvelope(state("disconnected"));
  await send("late", "local_agent");
  expect(list()).toBeNull();
});

it("takes nothing over from another agent with the same task id", async () => {
  await send("t", "local_agent", 60);
  sender = "a.two";
  await update("t", "local_agent", 7_000);
  document.querySelector<HTMLButtonElement>(".agent-switch.next")!.click();
  await tick();
  expect(rows()).toEqual(["subagent | (説明なし) | 7 秒前"]);
});

it("runs its clock only while something runs", async () => {
  const idle = vi.getTimerCount();
  await send("b", "local_bash");
  expect([list(), vi.getTimerCount()]).toEqual([null, idle + 1]);
  await finish("b", "local_bash");
  expect(vi.getTimerCount()).toBe(idle);

  await send("a", "local_agent");
  const folded = new Promise((done) => list()!.addEventListener("toggle", done));
  list()!.querySelector("summary")!.click();
  await folded;
  await finish("a", "local_agent");
  await send("a", "local_agent");
  expect([list()!.open, vi.getTimerCount()]).toEqual([false, idle + 1]); // still folded
  h.onEnvelope(state("disconnected"));
  await tick();
  expect(vi.getTimerCount()).toBe(idle);

  h.onEnvelope(state("idle"));
  await send("a", "local_agent");
  document.querySelector<HTMLButtonElement>("button.back")!.click();
  await tick();
  expect([list(), vi.getTimerCount()]).toEqual([null, idle]);
});
