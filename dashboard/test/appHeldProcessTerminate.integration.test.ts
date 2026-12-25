import "./isolation.setup";
// @vitest-environment jsdom
// issue #1880: an offline agent whose old process the runner still holds. A
// restore answers already_running; that agent then offers Terminate. Mounts
// the real App, which owns the refusal and the operator gate.
import { flushSync, mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../src/lib/i18n/index.svelte";
import { type Envelope, type KaoiroHandlers } from "../src/lib/protocol";

type Call = { agentId: string; resolve: () => void; reject: (error: Error) => void };

const captured = vi.hoisted(() => ({
  handlers: null as KaoiroHandlers | null,
  stops: [] as Call[],
}));

vi.mock("../src/lib/protocol", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/protocol")>();
  return {
    ...actual,
    connectKaoiro: (_url: string, handlers: KaoiroHandlers) => {
      captured.handlers = handlers;
      return {
        disconnect: () => {},
        reconnect: () => {},
        notifyOnline: () => {},
        getRestoreCwd: async () => null,
        restore: async () => {},
        deleteAgent: async () => {},
        restart: async () => {},
        stop: (agentId: string) =>
          new Promise<void>((resolve, reject) => {
            captured.stops.push({ agentId, resolve, reject });
          }),
      };
    },
    fetchPersonaManifest: async () => ({ kind: "unavailable" }),
    fetchAuthMethods: async () => ({ token: true, oauth: [] }),
  };
});

const App = (await import("../src/App.svelte")).default;

const LIVE = "host-a.a";
const LOST = "host-a.lost";
const OLD = "host-a.old";
const NEW = "host-a.new";
const HELD_CONFIRM = "は切断中です。古いプロセスが残っていれば終了します";
const HELD_NOTICE = "は起動を断られました。古いプロセスが残っているか";
const SENT_NOTICE = "の終了を依頼しました。10 秒ほど待ってから";
const HELD_TITLE = "復帰失敗: 古いプロセスが残っているか、起動の途中です";

const NAMES: Record<string, string> = { [LIVE]: "あお", [LOST]: "べに" };

let component: object | null = null;
let confirm: ReturnType<typeof vi.fn<(text?: string) => boolean>>;

function agent(id: string, state: Envelope["state"]): Envelope {
  return {
    version: "0",
    agent_id: id,
    persona: { id: "p", name: "P", sprite_set: "p" },
    display_name: NAMES[id] ?? id,
    ts: "2026-12-25T00:00:00Z",
    type: "state_change",
    state,
    payload: {},
    ext: { engine: "claude-code" },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await tick();
    flushSync();
  }
}

const handlers = () => captured.handlers!;
const card = (name: string) =>
  [...document.querySelectorAll<HTMLElement>("article.card")].find((el) =>
    el.textContent?.includes(name),
  );
const chip = (name: string, kind: "terminate" | "restore") =>
  card(name)?.querySelector<HTMLButtonElement>(`button.${kind}`) ?? null;
const detailButton = (kind: "terminate" | "restore" | "restart") =>
  document.querySelector<HTMLButtonElement>(`button.${kind}`);
const notice = () => document.querySelector(".spawn-notice")?.textContent ?? "";

async function press(element: HTMLButtonElement | null): Promise<void> {
  element!.click();
  await settle();
}

async function refuse(id: string, reason = "already_running"): Promise<void> {
  handlers().onSpawnResult?.({
    host_id: "host-a",
    agent_id: id,
    ok: false,
    reason,
  });
  await settle();
}

async function answerStop(index: number, failure?: string): Promise<void> {
  const call = captured.stops[index]!;
  if (failure === undefined) call.resolve();
  else call.reject(new Error(failure));
  await settle();
}

async function live(id: string, state: Envelope["state"]): Promise<void> {
  handlers().onEnvelope(agent(id, state));
  await settle();
}

async function open(id: string): Promise<void> {
  const name = NAMES[id]!;
  await press(document.querySelector<HTMLButtonElement>(
    `button[aria-label^="${name}"][aria-label$="の詳細を開く"]`,
  ));
}

/** LIVE is connected and busy, LOST lost its connection while the server
 *  stayed up, OLD is only in the directory (the server restarted). */
async function mountApp(role: "operator" | "viewer" = "operator"): Promise<void> {
  component = mount(App, { target: document.body });
  await vi.waitFor(() => {
    if (captured.handlers === null) throw new Error("not connected yet");
  });
  handlers().onStatus("connected");
  if (role === "operator") handlers().onHosts?.([], false);
  handlers().onSnapshot({
    [LIVE]: agent(LIVE, "tool_running"),
    [LOST]: agent(LOST, "disconnected"),
  });
  if (role === "operator") {
    handlers().onDirectory?.({
      [OLD]: {
        persona: { id: "p", name: "P", sprite_set: "p" },
        display_name: "くろ",
        last_seen: null,
      },
    });
  }
  await settle();
}

beforeEach(() => {
  captured.handlers = null;
  captured.stops = [];
  confirm = vi.fn<(text?: string) => boolean>().mockReturnValue(true);
  window.confirm = confirm;
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => ({
    ok: true,
    status: 200,
    json: async () => (String(input).includes("/session/ticket") ? { ticket: "t-1" } : {}),
  })));
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  });
});

afterEach(async () => {
  if (component !== null) await unmount(component);
  component = null;
  setLocale("ja");
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("offline tile of an agent whose process is still held (issue #1880)", () => {
  it.each([
    ["directory only", OLD, "くろ"],
    ["disconnected", LOST, "べに"],
  ])("swaps Restore for Terminate (%s)", async (_kind, id, name) => {
    await mountApp();
    expect(chip(name, "terminate")).toBeNull();
    expect(chip(name, "restore")).not.toBeNull();

    await refuse(id);

    expect(chip(name, "terminate")).not.toBeNull();
    expect(chip(name, "restore")).toBeNull();
    expect(card(name)!.querySelector(".error-icon")!.getAttribute("title"))
      .toBe(HELD_TITLE);
    expect(notice()).toContain(HELD_NOTICE);
    expect(notice()).toContain(`${name}(${id})`);
  });

  it("asks before it terminates, and Restore returns once relayed", async () => {
    await mountApp();
    await refuse(OLD);

    confirm.mockReturnValueOnce(false);
    await press(chip("くろ", "terminate"));
    expect(captured.stops).toHaveLength(0);
    expect(confirm.mock.calls[0]![0]).toContain(HELD_CONFIRM);

    await press(chip("くろ", "terminate"));
    expect(captured.stops.map((call) => call.agentId)).toEqual([OLD]);
    // Nothing changes until the server answers.
    expect(chip("くろ", "restore")).toBeNull();

    await answerStop(0);
    expect(chip("くろ", "restore")).not.toBeNull();
    expect(chip("くろ", "terminate")).toBeNull();
    expect(card("くろ")!.querySelector(".error-icon")).toBeNull();
    expect(notice()).toContain(SENT_NOTICE);
  });

  it("keeps Terminate and says why when the stop is not accepted", async () => {
    await mountApp();
    await refuse(OLD);
    await press(chip("くろ", "terminate"));
    await answerStop(0, "timeout");

    expect(chip("くろ", "terminate")).not.toBeNull();
    expect(chip("くろ", "restore")).toBeNull();
    expect(notice()).toContain("終了できません (timeout)");
  });

  it("leaves other refusals as they were", async () => {
    await mountApp();
    await refuse(OLD, "error");

    expect(chip("くろ", "terminate")).toBeNull();
    expect(chip("くろ", "restore")).not.toBeNull();
    expect(card("くろ")!.querySelector(".error-icon")!.getAttribute("title"))
      .toBe("復帰失敗: error");
    expect(notice()).toContain("起動に失敗");
    expect(notice()).not.toContain(HELD_NOTICE);
  });

  it("keeps the ordinary wording for a launch just requested", async () => {
    await mountApp();
    await refuse(NEW);

    expect(notice()).toContain("起動に失敗");
    expect(notice()).not.toContain(HELD_NOTICE);
  });

  it("forgets the refusal once the agent is back", async () => {
    await mountApp();
    await refuse(LOST);
    await live(LOST, "idle");
    await live(LOST, "disconnected");

    expect(chip("べに", "terminate")).toBeNull();
    expect(chip("べに", "restore")).not.toBeNull();
  });

  it("forgets the refusal at a rejoin that skips the live state", async () => {
    await mountApp();
    await refuse(LOST);
    // The agent comes back while this dashboard is away.
    handlers().onStatus("disconnected");
    handlers().onStatus("connected");
    handlers().onJoinEnded?.();
    handlers().onJoined?.();
    handlers().onHosts?.([], false);
    handlers().onSnapshot({ [LOST]: agent(LOST, "idle") });
    await settle();
    await live(LOST, "disconnected");

    expect(chip("べに", "terminate")).toBeNull();
    expect(chip("べに", "restore")).not.toBeNull();
  });

  it("offers nothing between the socket opening and the next join", async () => {
    await mountApp();
    await refuse(LOST);
    handlers().onJoinEnded?.();
    handlers().onStatus("disconnected");
    handlers().onStatus("connected");
    await settle();

    expect(chip("べに", "terminate")).toBeNull();
    expect(chip("べに", "restore")).not.toBeNull();
  });

  it("ignores already_running that arrives after the agent is back", async () => {
    await mountApp();
    await live(LOST, "idle");
    await refuse(LOST);
    expect(notice()).toContain("起動に失敗");
    await live(LOST, "disconnected");

    expect(chip("べに", "terminate")).toBeNull();
    expect(chip("べに", "restore")).not.toBeNull();
  });

  it.each(["card", "detail"])(
    "offers no Terminate on the %s while the dashboard is disconnected",
    async (where) => {
      await mountApp();
      if (where === "detail") await open(LOST);
      await refuse(LOST);
      const terminate = () => where === "card"
        ? chip("べに", "terminate")
        : detailButton("terminate");
      expect(terminate()).not.toBeNull();

      handlers().onStatus("disconnected");
      await settle();
      expect(terminate()).toBeNull();
    },
  );

  it.each([
    ["success", true, "起動しました"],
    ["failure", false, "起動に失敗"],
  ])("keeps another agent's %s notice", async (_kind, ok, text) => {
    await mountApp();
    await refuse(OLD);
    handlers().onSpawnResult?.({
      host_id: "host-a",
      agent_id: NEW,
      ok,
      ...(ok ? {} : { reason: "error" }),
    });
    await settle();

    await press(chip("くろ", "terminate"));
    await answerStop(0, "timeout");

    expect(captured.stops).toHaveLength(1);
    expect(notice()).toContain(text);
  });
});

describe("detail view of a held agent (issue #1880)", () => {
  it("offers Terminate, not Restart, and Restore returns", async () => {
    await mountApp();
    await open(LOST);
    expect(detailButton("restore")).not.toBeNull();
    expect(detailButton("terminate")).toBeNull();

    await refuse(LOST);
    expect(detailButton("terminate")).not.toBeNull();
    expect(detailButton("restore")).toBeNull();
    expect(detailButton("restart")).toBeNull();

    confirm.mockReturnValueOnce(false);
    await press(detailButton("terminate"));
    expect(captured.stops).toHaveLength(0);
    expect(confirm.mock.calls[0]![0]).toContain(HELD_CONFIRM);

    await press(detailButton("terminate"));
    expect(captured.stops.map((call) => call.agentId)).toEqual([LOST]);
    await answerStop(0);
    expect(detailButton("restore")).not.toBeNull();
    expect(detailButton("terminate")).toBeNull();
    expect(notice()).toContain(SENT_NOTICE);
  });

  it("offers a viewer no Terminate", async () => {
    await mountApp("viewer");
    await open(LIVE);
    await live(LIVE, "disconnected");
    await refuse(LIVE);

    expect(detailButton("terminate")).toBeNull();
  });
});

describe("terminating a connected agent keeps its confirmation", () => {
  it.each(["card", "detail"])("on the %s", async (where) => {
    await mountApp();
    if (where === "detail") await open(LIVE);
    confirm.mockReturnValue(false);

    await press(where === "card"
      ? chip("あお", "terminate")
      : detailButton("terminate"));

    const text = confirm.mock.calls[0]![0] ?? "";
    expect(text).toContain("終了すると進行中の作業は失われる可能性があります");
    expect(text).not.toContain(HELD_CONFIRM);
    expect(captured.stops).toHaveLength(0);
  });
});
