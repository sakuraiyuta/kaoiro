import "./isolation.setup";
// @vitest-environment jsdom
// issue #2138: an operation in the permission dock counts only for the request
// it began on, Allow waits one second, and a truncated request needs the
// operator's own choice. Every check compares the arguments sent.
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AgentDetail from "../src/lib/AgentDetail.svelte";
import type { Envelope, KaoiroConnection } from "../src/lib/protocol";
import { makeReactiveAgentDetailProps } from "./reactiveProps.svelte";

const OFFER = {
  one: "23aaf6cc-9357-4115-8ab1-941962b06d59",
  two: "87e52cde-9357-4115-8ab1-941962b06d59",
};
const offered = (id: keyof typeof OFFER, command = id as string) => ({
  request_id: id, tool_name: "Bash", input: { command },
  remember: { id: OFFER[id], scope: "session",
    allows: [{ tool: "Bash", match: "exact", value: command }] },
});
const big = (id: string, more: object = {}) =>
  ({ request_id: id, tool_name: "Write", truncated: true, ...more });
const MARKED = { input: { tool_call_id: "c1", kaoiro_input_omitted: "too large" } };

const ALLOW = ".permission-actions .allow";
const DENY = ".permission-actions .deny";
const REMEMBER = ".remember input";
const UNSEEN = ".permission-unseen input";

let mounted: object | undefined;

beforeEach(() => {
  // jsdom stamps events with Date.now(), the dock waits by performance.now():
  // only a fake clock that starts at 0 gives both the same origin.
  vi.useFakeTimers({ now: 0 });
  expect(new Event("x").timeStamp).toBe(performance.now());
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () =>
    ({ matches: true, addEventListener() {}, removeEventListener() {} }) });
});
afterEach(async () => {
  if (mounted) await unmount(mounted);
  mounted = undefined;
  document.body.innerHTML = "";
  vi.useRealTimers();
});

function open(request: object | null, agent = "host.a") {
  const sent: unknown[][] = [];
  const replies: { reject: (error: Error) => void }[] = [];
  const connection = {
    sendPermissionDecision: (...args: unknown[]) => {
      sent.push(args);
      return new Promise<void>((_, reject) => replies.push({ reject }));
    },
  } as unknown as KaoiroConnection;
  // Every envelope is read back from JSON, as a resent one is.
  const envelope = (value: object | null, id: string) => JSON.parse(JSON.stringify({
    version: "0", agent_id: id, ts: "2026-12-29T00:00:00Z", type: "state_change",
    state: "waiting_permission", payload: {}, ext: { pending_permission: value },
    persona: { id: "p", name: "P", sprite_set: "p" },
  })) as Envelope;
  const props = makeReactiveAgentDetailProps({
    envelope: envelope(request, agent), connection, onClose: () => {},
  });
  mounted = mount(AgentDetail, { target: document.body, props });
  flushSync();
  const show = (value: object | null, id = agent) => {
    props.envelope = envelope(value, id);
    flushSync();
  };
  return { sent, replies, show };
}

const find = <T extends HTMLElement = HTMLInputElement & HTMLButtonElement>(selector: string) =>
  document.querySelector<T>(selector)!;
const pass = (ms: number) => { vi.advanceTimersByTime(ms); flushSync(); };
const fire = (target: Element, event: Event) => { target.dispatchEvent(event); flushSync(); return event; };
const events = { bubbles: true, cancelable: true };
const pointerdown = (target: Element) =>
  fire(target, new PointerEvent("pointerdown", { ...events, isPrimary: true }));
const click = (target: Element, detail = 1) => fire(target, new MouseEvent("click", { ...events, detail }));
const key = (target: Element, name: string, repeat = false) =>
  fire(target, new KeyboardEvent("keydown", { ...events, key: name, repeat }));

/** How each input begins and ends, with the click a browser makes of it. */
const INPUTS = {
  pointer: { down: pointerdown, up: (target: Element) => { click(target); } },
  Space: { down: (target: Element) => { key(target, " "); }, up: (target: Element) => { click(target, 0); } },
  Enter: { down: (target: Element) => { if (!key(target, "Enter").defaultPrevented) click(target, 0); }, up: () => {} },
  "click()": { down: () => {}, up: (target: Element) => { click(target, 0); } },
};
type Input = keyof typeof INPUTS;
const inputs = Object.keys(INPUTS) as Input[];
const use = (input: Input, selector: string) => {
  INPUTS[input].down(find(selector));
  INPUTS[input].up(find(selector));
};

describe("Allow waits one second", () => {
  for (const input of inputs) {
    for (const remember of [false, true]) {
      it.each([[0, 0], [999, 0], [1_000, 1]])(
        `${input}, remember=${remember}: %i ms after the request, %i sent`, (ms, count) => {
          const { sent } = open(offered("one"));
          if (remember) use("click()", REMEMBER);
          pass(ms);
          use(input, ALLOW);
          const answer = ["host.a", "one", true, ...(remember ? [OFFER.one] : [])];
          expect(sent).toEqual(Array(count).fill(answer));
          // The press itself starts the wait again, sent or not.
          pass(999);
          use(input, ALLOW);
          expect(sent).toHaveLength(count);
          pass(1_000);
          use(input, ALLOW);
          expect(sent).toEqual(Array(count + 1).fill(answer));
        });
    }
    it(`${input}: Deny is sent at once`, () => {
      const { sent } = open(offered("one"));
      use(input, DENY);
      expect(sent).toEqual([["host.a", "one", false]]);
    });
  }

  it.each(["pointer", "Space"] as const)("%s: refuses a press that began in the wait", (input) => {
    const { sent } = open(offered("one"));
    pass(999);
    INPUTS[input].down(find(ALLOW));
    pass(500);
    INPUTS[input].up(find(ALLOW));
    expect(sent).toEqual([]);
  });

  it("shows the wait", () => {
    open(offered("one"));
    const state = () => [find(ALLOW).disabled, find(ALLOW).getAttribute("aria-disabled")];
    expect(state()).toEqual([false, "true"]);
    pass(1_000);
    expect(state()).toEqual([false, "false"]);
  });

  it("can be repeated after a send that failed, and a late failure starts nothing", async () => {
    const { sent, replies, show } = open(offered("one"));
    pass(1_000);
    use("pointer", ALLOW);
    replies[0]!.reject(new Error("no reply"));
    await vi.advanceTimersByTimeAsync(1_000);
    use("pointer", ALLOW);
    expect(sent).toHaveLength(2);
    show(offered("two"));
    replies[1]!.reject(new Error("late"));
    await vi.advanceTimersByTimeAsync(999);
    use("pointer", ALLOW);
    expect(sent).toHaveLength(2);
  });
});

describe("what counts as another request", () => {
  const minimize = () => { find(".dock-min").click(); flushSync(); find(".dock-bar-perm").click(); flushSync(); };
  type Show = ReturnType<typeof open>["show"];
  const changes: [string, (show: Show) => void, string, "one" | "two"][] = [
    ["the next request", (show) => show(offered("two")), "host.a", "two"],
    ["A to B to A", (show) => { show(offered("two")); show(offered("one")); }, "host.a", "one"],
    ["another agent", (show) => show(offered("one"), "host.b"), "host.b", "one"],
    ["another input under the same id", (show) => show(offered("one", "other")), "host.a", "one"],
    ["another offer under the same id", (show) => show({ ...offered("one"),
      remember: { ...offered("one").remember, allows: offered("two").remember.allows } }), "host.a", "one"],
    ["another tool under the same id", (show) => show({ ...offered("one"), tool_name: "Shell" }), "host.a", "one"],
    ["gone and back", (show) => { show(null); show(offered("one")); }, "host.a", "one"],
    ["minimized and opened", minimize, "host.a", "one"],
  ];
  for (const [name, change, agent, id] of changes) {
    it(`${name}: waits again and clears the choice`, () => {
      const { sent, show } = open(offered("one"));
      find<HTMLDetailsElement>(".permission-dock details").open = false;
      use("pointer", REMEMBER);
      expect(find(REMEMBER).checked).toBe(true);
      pass(5_000);
      change(show);
      expect(find(REMEMBER).checked).toBe(false);
      expect(find<HTMLDetailsElement>(".permission-dock details").open).toBe(true);
      pass(999);
      use("pointer", ALLOW);
      expect(sent).toEqual([]);
      pass(1_000);
      use("pointer", ALLOW);
      expect(sent).toEqual([[agent, id, true]]);
    });

    // A finger that stays down makes the browser click the new control under it.
    it.each([["Allow", ALLOW], ["Deny", DENY], ["remember", REMEMBER]])(
      `${name}: a press begun before on %s does not reach it`, (_target, target) => {
        const { sent, show } = open(offered("one"));
        pass(1_000);
        pointerdown(find(target));
        change(show);
        pass(5_000);
        click(find(target));
        expect(sent).toEqual([]);
        expect(find(REMEMBER).checked).toBe(false);
      });
  }

  // An offer changes with its command, so this request has none.
  it("only the input changed: waits again", () => {
    const plain = (command: string) => ({ request_id: "one", tool_name: "Bash", input: { command } });
    const { sent, show } = open(plain("one"));
    pass(1_000);
    show(plain("other"));
    pass(999);
    use("pointer", ALLOW);
    expect(sent).toEqual([]);
  });

  it("only the truncation changed: waits again", () => {
    const plain = { request_id: "one", tool_name: "Bash", input: { command: "one" } };
    const { sent, show } = open({ ...plain, truncated: true });
    use("pointer", UNSEEN);
    pass(1_000);
    show(plain);
    use("pointer", ALLOW);
    show({ ...plain, truncated: true });
    expect(find(UNSEEN).checked).toBe(false);
    expect(sent).toEqual([]);
  });

  it("the same request sent again changes nothing, also while it is pressed", () => {
    const { sent, show } = open(offered("one"));
    use("pointer", REMEMBER);
    for (let i = 0; i < 4; i++) { pass(250); show(offered("one")); }
    pointerdown(find(ALLOW));
    show(offered("one"));
    click(find(ALLOW));
    expect(sent).toEqual([["host.a", "one", true, OFFER.one]]);
    find(".dock-min").click();
    flushSync();
    show(offered("one"));
    expect(find(".dock-bar-perm")).not.toBeNull();
    show(offered("two"));
    expect(find(".dock-bar-perm")).toBeNull();
  });
});

describe("a pointer click needs the latest press to be on its own control", () => {
  const targets = [["Allow", ALLOW], ["Deny", DENY], ["remember", REMEMBER], ["unseen", UNSEEN]] as const;
  const request = (target: string) => target === UNSEEN ? big("one") : offered("one");
  const taken = (sent: unknown[], target: string) => sent.length + Number(find(target).checked ?? false);

  for (const [name, target] of targets) {
    it.each([
      ["nothing", () => {}],
      ["the log", () => { pointerdown(document.body); }],
      ["another place in the dock", () => { pointerdown(find(".permission-dock .permission-tool")); }],
      ["the control, then the log", () => { pointerdown(find(target)); pointerdown(document.body); }],
    ])(`${name}: not after a press on %s`, (_where, press) => {
      const { sent } = open(request(target));
      pass(1_000);
      press();
      expect(click(find(target)).defaultPrevented).toBe(true);
      expect(taken(sent, target)).toBe(0);
    });

    it(`${name}: not after a completed press on it and a new one outside`, () => {
      const { sent } = open(request(target));
      pass(1_000);
      use("pointer", target);
      expect(taken(sent, target)).toBe(1);
      pass(1_000);
      pointerdown(document.body);
      click(find(target));
      expect(taken(sent, target)).toBe(1);
    });

    it(`${name}: not after its press was cancelled`, () => {
      const { sent } = open(request(target));
      pass(1_000);
      pointerdown(find(target));
      fire(find(target), new PointerEvent("pointercancel", { ...events, isPrimary: true }));
      click(find(target));
      expect(taken(sent, target)).toBe(0);
    });

    it(`${name}: other keys during a press change nothing`, () => {
      for (const input of ["pointer", "Space"] as const) {
        const { sent } = open(request(target));
        pass(1_000);
        INPUTS[input].down(find(target));
        pass(1);
        for (const other of ["Shift", "Tab", "ArrowDown", "Escape"]) key(find(target), other);
        INPUTS[input].up(find(target));
        expect(taken(sent, target)).toBe(1);
        void unmount(mounted!);
        document.body.innerHTML = "";
      }
      mounted = undefined;
    });

    it(`${name}: a repeated Enter and a Space begun elsewhere are stopped`, () => {
      open(request(target));
      expect(key(find(target), "Enter", true).defaultPrevented).toBe(true);
      expect(key(find(target), " ", true).defaultPrevented).toBe(true);
      expect(key(find(target), " ").defaultPrevented).toBe(false);
      expect(key(find(target), " ", true).defaultPrevented).toBe(false);
    });
  }

  it("a key used in the wait does not spend a later click()", () => {
    const { sent } = open(offered("one"));
    key(find(ALLOW), "ArrowUp");
    key(find(ALLOW), " ");
    fire(find(ALLOW), new FocusEvent("focusout", { bubbles: true }));
    pass(1_000);
    use("click()", ALLOW);
    expect(sent).toHaveLength(1);
  });

  it("leaves the keys and clicks of the input alone", () => {
    open(offered("one"));
    const summary = find(".permission-dock summary");
    expect(key(summary, "Enter", true).defaultPrevented).toBe(false);
    expect(click(summary).defaultPrevented).toBe(false);
  });

  it.each([[".remember label", REMEMBER], [".permission-unseen", UNSEEN]])(
    "a press on the label %s changes its choice once", (label, target) => {
      open(request(target));
      for (const checked of [true, false]) {
        pointerdown(find(label));
        click(find(label));
        expect(find(target).checked).toBe(checked);
      }
    });
});

describe("a truncated request", () => {
  const TEXT = "要求が大きすぎて (16 KB 超)、中身を表示できません。";
  const state = () => [find(ALLOW).disabled, find(ALLOW).getAttribute("aria-disabled")];

  for (const [name, more] of [["without input", {}], ["with the notice of the engine", MARKED],
    ["with an offer", { remember: offered("one").remember }]] as const) {
    it(`${name}: is allowed only after the choice`, () => {
      const { sent } = open(big("one", more));
      const dock = find(".permission-dock").textContent;
      expect(dock).toContain(TEXT);
      expect(dock!.includes("kaoiro_input_omitted")).toBe(more === MARKED);
      expect(find(REMEMBER)).toBeNull();
      pass(1_000);
      expect(state()).toEqual([true, "true"]);
      // Neither the button nor the send may rely on the other.
      find(ALLOW).disabled = false;
      use("click()", ALLOW);
      expect(sent).toEqual([]);
      find(ALLOW).disabled = true;
      use("pointer", UNSEEN);
      expect(state()).toEqual([false, "true"]);
      pass(999);
      use("pointer", ALLOW);
      expect(sent).toEqual([]);
      pass(1_000);
      expect(state()).toEqual([false, "false"]);
      use("pointer", ALLOW);
      expect(sent).toEqual([["host.a", "one", true]]);
      use("pointer", UNSEEN);
      expect(state()).toEqual([true, "true"]);
    });

    it(`${name}: is denied at once`, () => {
      const { sent } = open(big("one", more));
      use("pointer", DENY);
      expect(sent).toEqual([["host.a", "one", false]]);
    });
  }

  it("a press while Allow is disabled sends nothing and does not start the wait again", () => {
    const { sent } = open(big("one"));
    pass(500);
    pointerdown(find(ALLOW));
    // Like a browser, click() fires no event on a disabled button.
    find(ALLOW).click();
    use("pointer", UNSEEN);
    pass(499);
    expect(find(ALLOW).getAttribute("aria-disabled")).toBe("true");
    expect(sent).toEqual([]);
    pass(1);
    use("pointer", ALLOW);
    expect(sent).toEqual([["host.a", "one", true]]);
  });

  it("starts each request without the choice and keeps it when sent again", () => {
    const { show } = open(big("one"));
    const choose = () => { use("pointer", UNSEEN); expect(find(UNSEEN).checked).toBe(true); };
    choose();
    show(big("one"));
    expect(find(UNSEEN).checked).toBe(true);
    for (const change of [
      () => show(big("two")),
      () => { show(big("one")); show(big("two")); },
      () => show(big("two"), "host.b"),
      () => { find(".dock-min").click(); flushSync(); find(".dock-bar-perm").click(); flushSync(); },
    ]) {
      change();
      expect(find(UNSEEN).checked).toBe(false);
      choose();
    }
  });

  it("offers no such choice when the input is shown", () => {
    open(offered("one"));
    expect(find(UNSEEN)).toBeNull();
  });
});
