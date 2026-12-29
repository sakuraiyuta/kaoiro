// issue #2138: which request a press in the permission dock answers, with the
// clicks that a real browser makes of mouse, touch and key input. The rows of a
// test run at once in pages of their own, because each one waits in real time:
// the dock compares event times, which a fake page clock does not move.
import { expect, test, type Browser, type CDPSession, type Page } from "@playwright/test";

const AGENT = "host.approval";
const ALLOW = ".permission-actions .allow";
const DENY = ".permission-actions .deny";
const REMEMBER = ".remember input";
const UNSEEN = ".permission-unseen input";
const OFFER = {
  a: "23aaf6cc-9357-4115-8ab1-941962b06d59",
  b: "87e52cde-9357-4115-8ab1-941962b06d59",
};
type Id = keyof typeof OFFER;
interface Request { request_id: string; tool_name: string; input?: { command: string }; truncated?: boolean }

const bash = (id: Id, command = `run ${id}`): Request =>
  ({ request_id: id, tool_name: "Bash", input: { command } });
const offered = (id: Id): Request & { remember: object } => ({ ...bash(id), remember: { id: OFFER[id], scope: "session",
  allows: [{ tool: "Bash", match: "exact", value: `run ${id}` }] } });
const big = (id: Id): Request => ({ request_id: id, tool_name: `Write ${id}`, truncated: true });
const textOf = (request: Request) => request.input?.command ?? request.tool_name;
const allow = (id: Id, remember = false) => ({ version: "0", agent_id: AGENT, request_id: id,
  allow: true, ...(remember && { remember: OFFER[id] }) });
const deny = (id: Id) => ({ version: "0", agent_id: AGENT, request_id: id, allow: false });

interface Dock {
  page: Page;
  wait: (ms: number) => Promise<void>;
  /** Shows a request, or none, and waits until the dock has it. */
  show: (request: Request | null) => Promise<void>;
  /** Sends the shown request again; nothing on the page changes. */
  resend: (request: Request) => Promise<void>;
  failSends: () => void;
  /** Focuses a control and points at its middle. */
  aim: (selector: string) => Promise<void>;
  tabTo: (selector: string) => Promise<void>;
  touch: (type: "Start" | "Move" | "End" | "Cancel") => Promise<void>;
  at: { x: number; y: number; radiusX?: number; radiusY?: number };
}
interface Row {
  name: string;
  /** The decisions the operation itself sends. */
  sends?: object[];
  run: (dock: Dock) => Promise<void>;
  first?: Request;
  on?: string;
  /** Whether the choice named by `on` is made afterwards. */
  chosen?: boolean;
  /** What a new click on Allow sends in the end; a missing consent is given. */
  last?: object;
}

const envelope = (request: Request | null) => ({
  version: "0", agent_id: AGENT, type: "state_change", state: "waiting_permission",
  ts: "2026-12-29T00:00:00Z", display_name: "Approval peer", payload: {},
  ext: { pending_permission: request }, persona: { id: "mio", name: "Mio", sprite_set: "mio" },
});

async function middle(dock: Dock, selector: string): Promise<{ x: number; y: number }> {
  const box = (await dock.page.locator(`.permission-dock ${selector}`).boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function check(browser: Browser, row: Row): Promise<string[]> {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 },
    locale: "en-US", hasTouch: true, reducedMotion: "reduce" });
  const page = await context.newPage();
  const first = row.first ?? bash("a");
  const on = row.on ?? ALLOW;
  const sent: object[] = [];
  let fails = false;
  let push: (request: Request | null) => void = () => {};
  await page.route("**/session/**", (route) =>
    route.fulfill({ json: { ticket: "test", token: true, oauth: [] } }));
  await page.route("**/api/**", (route) => route.fulfill({ json: {} }));
  await page.routeWebSocket("**/client/websocket**", (ws) => {
    const send = (event: string, payload: object) =>
      ws.send(JSON.stringify([null, null, "agents:lobby", event, { version: "0", ...payload }]));
    push = (request) => send("envelope", envelope(request));
    ws.onMessage((raw) => {
      const [join, ref, topic, event, payload] = JSON.parse(String(raw));
      if (event === "permission_decision") sent.push(payload);
      ws.send(JSON.stringify([join, ref, topic, "phx_reply", {
        status: fails && event === "permission_decision" ? "error" : "ok",
        response: { action_marker: "v1", action_marker_clear: "v1" } }]));
      if (event !== "phx_join") return;
      send("snapshot", { agents: { [AGENT]: envelope(first) } });
      send("hosts", { hosts: {} });
      send("action_marker_snapshot", { agents: {}, requests: { [AGENT]: [{ kind: "permission" }] } });
    });
  });
  const control = (selector: string) => page.locator(`.permission-dock ${selector}`);
  const session: CDPSession = await context.newCDPSession(page);
  const dock: Dock = {
    page, at: { x: 0, y: 0 },
    wait: (ms) => page.waitForTimeout(ms),
    show: async (request) => {
      push(request);
      await page.locator(".permission-dock", request ? { hasText: textOf(request) } : {})
        .waitFor({ state: request ? "visible" : "detached", timeout: 5_000 });
    },
    resend: async (request) => { push(request); await page.waitForTimeout(60); },
    failSends: () => { fails = true; },
    aim: async (selector) => {
      await control(selector).focus();
      dock.at = await middle(dock, selector);
      await page.mouse.move(dock.at.x, dock.at.y);
    },
    tabTo: async (selector) => {
      for (let i = 0; i < 40; i++) {
        await page.keyboard.press("Tab");
        if (await control(selector).evaluate((e) => e === document.activeElement)) return;
      }
      throw new Error(`Tab never reached ${selector}`);
    },
    touch: async (type) => {
      await session.send("Input.dispatchTouchEvent", { type: `touch${type}`,
        touchPoints: type === "End" || type === "Cancel" ? [] : [dock.at] });
    },
  };
  const problems: string[] = [];
  const same = (what: string, got: unknown, want: unknown) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      problems.push(`${row.name}: ${what} ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
    }
  };
  const order = (list: object[]) => list.map((d) => Object.fromEntries(Object.entries(d).sort()));
  try {
    await page.goto("/");
    await page.locator(".marker-toggle").click();
    await page.getByRole("dialog").getByRole("button", { name: "Approval peer" }).click();
    await control(ALLOW).waitFor();
    await dock.wait(1_080);
    await dock.aim(on === ALLOW && first.truncated ? DENY : on);
    await row.run(dock);
    await dock.wait(60);
    const count = sent.length;
    same("sent", order(sent), order(row.sends ?? []));
    if (row.chosen !== undefined) same("chosen", await control(on).isChecked(), row.chosen);
    await dock.wait(1_080);
    if (await control(UNSEEN).count()) await control(UNSEEN).check();
    await control(ALLOW).click();
    await dock.wait(60);
    same("a new click sent", order(sent.slice(count)), order([row.last ?? allow("a")]));
  } catch (error) {
    problems.push(`${row.name}: ${String(error).split("\n")[0]}`);
  }
  await context.close();
  return problems;
}

function rows(title: string, list: Row[]): void {
  test(title, async ({ browser }) => {
    test.setTimeout(120_000);
    const queue = [...list];
    const problems: string[] = [];
    await Promise.all(Array.from({ length: 8 }, async () => {
      for (let row = queue.shift(); row; row = queue.shift()) problems.push(...await check(browser, row));
    }));
    expect(problems).toEqual([]);
  });
}

const HOLD = {
  mouse: { down: (d: Dock) => d.page.mouse.down(), up: (d: Dock) => d.page.mouse.up() },
  Space: { down: (d: Dock) => d.page.keyboard.down("Space"), up: (d: Dock) => d.page.keyboard.up("Space") },
  touch: { down: (d: Dock) => d.touch("Start"), up: (d: Dock) => d.touch("End") },
};
const press = (d: Dock, ...keys: string[]) =>
  keys.reduce((done, key) => done.then(() => d.page.keyboard.press(key)), Promise.resolve());

for (const [input, { down, up }] of Object.entries(HOLD)) {
  rows(`${input}: a press on Allow or Deny`, [
    { name: "held over A to B", last: allow("b"),
      run: async (d) => { await down(d); await d.show(bash("b")); await d.wait(1_150); await up(d); } },
    { name: "held over A to B to A",
      run: async (d) => { await down(d); await d.show(bash("b")); await d.show(bash("a")); await d.wait(1_150); await up(d); } },
    { name: "held while the dock goes and returns",
      run: async (d) => { await down(d); await d.show(null); await d.show(bash("a")); await d.wait(1_150); await up(d); } },
    { name: "held over another input of the same id",
      run: async (d) => { await down(d); await d.show(bash("a", "other")); await d.wait(1_150); await up(d); } },
    { name: "held over A to B, then Tab to Allow, Shift, ArrowDown", last: allow("b"),
      run: async (d) => { await down(d); await d.show(bash("b")); await d.wait(1_150); await d.tabTo(ALLOW);
        await press(d, "Shift", "ArrowDown"); await up(d); } },
    { name: "begun in the wait and ended after it", last: allow("b"),
      run: async (d) => { await d.show(bash("b")); await d.wait(300); await d.aim(ALLOW); await down(d); await d.wait(1_000); await up(d); } },
    { name: "begun in the wait, with Shift between", last: allow("b"),
      run: async (d) => { await d.show(bash("b")); await d.wait(300); await d.aim(ALLOW); await down(d); await d.wait(1_000);
        await press(d, "Shift"); await up(d); } },
    { name: "held on A for 300 ms, with other keys between", sends: [allow("a")],
      run: async (d) => { await down(d); await d.wait(300); await press(d, "Shift", "ArrowDown"); await up(d); } },
    { name: "A is sent again during the press", sends: [allow("a")],
      run: async (d) => { await down(d); await d.resend(bash("a")); await d.resend(bash("a")); await up(d); } },
    { name: "Deny at once on B", sends: [deny("b")], last: allow("b"),
      run: async (d) => { await d.show(bash("b")); await d.aim(DENY); await down(d); await up(d); } },
    { name: "Deny held over A to B", on: DENY, last: allow("b"),
      run: async (d) => { await down(d); await d.show(bash("b")); await d.wait(150); await up(d); } },
    { name: "Deny while A is sent again", on: DENY, sends: [deny("a")],
      run: async (d) => { await down(d); await d.resend(bash("a")); await up(d); } },
    { name: "Allow of a truncated request without the consent", first: big("a"),
      run: async (d) => { const box = (await d.page.locator(ALLOW).boundingBox())!;
        await d.page.evaluate(() => (document.activeElement as HTMLElement).blur());
        d.at = { x: box.x + 20, y: box.y + 10 }; await d.page.mouse.move(d.at.x, d.at.y); await down(d); await up(d); } },
  ]);
  for (const [name, on, make, remembered] of [
    ["the session choice", REMEMBER, offered, true], ["the consent", UNSEEN, big, false],
  ] as const) {
    rows(`${input}: ${name}`, [
      { name: "held over A to B", chosen: false, last: allow("b"),
        run: async (d) => { await down(d); await d.show(make("b")); await d.wait(150); await up(d); } },
      { name: "held over A to B to A", chosen: false,
        run: async (d) => { await down(d); await d.show(make("b")); await d.show(make("a")); await d.wait(150); await up(d); } },
      { name: "made on A, then B", chosen: false, last: allow("b"),
        run: async (d) => { await down(d); await up(d); await d.show(make("b")); } },
      { name: "made on B", chosen: true, last: allow("b", remembered),
        run: async (d) => { await d.show(make("b")); await d.aim(on); await down(d); await up(d); } },
      { name: "made on B, then Allow in the wait", chosen: true, last: allow("b", remembered),
        run: async (d) => { await d.show(make("b")); await d.aim(on); await down(d); await up(d);
          await d.aim(ALLOW); await down(d); await up(d); } },
      { name: "A is sent again during the press", chosen: true, last: allow("a", remembered),
        run: async (d) => { await down(d); await d.resend(make("a")); await up(d); } },
    ].map((row): Row => ({ ...row, on, first: make("a") })));
  }
}

rows("keys, bursts and clicks without a press", [
  { name: "Enter held over A to B", sends: [allow("a")], last: allow("b"),
    run: async (d) => { await d.page.keyboard.down("Enter"); await d.show(bash("b"));
      for (let i = 0; i < 40; i++) { await d.page.keyboard.down("Enter"); await d.wait(30); } await d.page.keyboard.up("Enter"); } },
  { name: "Enter over A to B, Tab to Allow, Shift, repeat", sends: [allow("a")], last: allow("b"),
    run: async (d) => { await d.page.keyboard.down("Enter"); await d.show(bash("b")); await d.wait(1_150); await d.tabTo(ALLOW);
      await press(d, "Shift"); await d.page.keyboard.down("Enter"); await d.page.keyboard.up("Enter"); } },
  { name: "Enter held on A, repeated after the wait", sends: [allow("a")],
    run: async (d) => { await d.page.keyboard.down("Enter"); await d.wait(1_150); await d.page.keyboard.down("Enter"); await d.page.keyboard.up("Enter"); } },
  { name: "Enter on Deny over A to B, repeated on Deny", on: DENY, sends: [deny("a")], last: allow("b"),
    run: async (d) => { await d.page.keyboard.down("Enter"); await d.show(bash("b")); await d.aim(DENY);
      for (let i = 0; i < 5; i++) await d.page.keyboard.down("Enter"); await d.page.keyboard.up("Enter"); } },
  { name: "Enter twice, 1.1 s apart", sends: [allow("a"), allow("a")],
    run: async (d) => { await press(d, "Enter"); await d.wait(1_100); await press(d, "Enter"); } },
  { name: "Space begun on nothing, Tab to Allow, repeat, up",
    run: async (d) => { await d.page.evaluate(() => (document.activeElement as HTMLElement).blur());
      await d.page.keyboard.down("Space"); await d.tabTo(ALLOW); await d.page.keyboard.down("Space"); await d.page.keyboard.up("Space"); } },
  { name: "Space, Tab away and back, up, then a new Space", sends: [allow("a")],
    run: async (d) => { await d.page.keyboard.down("Space"); await press(d, "Tab", "Shift+Tab"); await d.page.keyboard.up("Space"); await press(d, "Space"); } },
  { name: "15 clicks 120 ms apart, from A to B", sends: [allow("a")], last: allow("b"),
    run: async (d) => { await d.page.mouse.click(d.at.x, d.at.y); await d.show(bash("b"));
      for (let i = 0; i < 15; i++) { await d.page.mouse.click(d.at.x, d.at.y); await d.wait(120); } } },
  { name: "A sent again every 250 ms, then a click", sends: [allow("a")],
    run: async (d) => { await d.show(bash("b")); await d.show(bash("a"));
      for (let i = 0; i < 5; i++) { await d.wait(190); await d.resend(bash("a")); } await d.page.mouse.click(d.at.x, d.at.y); } },
  { name: "a refused send, then a new click", sends: [allow("a"), allow("a")],
    run: async (d) => { d.failSends(); await d.page.locator(ALLOW).click(); await d.wait(1_100); await d.page.locator(ALLOW).click(); } },
  { name: "click() on Allow", sends: [allow("a")],
    run: (d) => d.page.locator(ALLOW).evaluate((e: HTMLElement) => e.click()) },
  { name: "click() on Allow in the wait", last: allow("b"),
    run: async (d) => { await d.show(bash("b")); await d.page.locator(ALLOW).evaluate((e: HTMLElement) => e.click()); } },
  { name: "ArrowUp in the wait, then click()", sends: [allow("b")], last: allow("b"),
    run: async (d) => { await d.show(bash("b")); await d.aim(ALLOW); await press(d, "ArrowUp"); await d.wait(1_050);
      await d.page.locator(ALLOW).evaluate((e: HTMLElement) => e.click()); } },
  { name: "a double click on the minimized bar",
    run: async (d) => { await d.page.locator(".permission-dock .dock-min").click(); const box = (await d.page.locator(".dock-bar-perm").boundingBox())!;
      await d.page.mouse.dblclick(box.x + box.width / 4, box.y + box.height / 2); } },
  ...(["mouse", "touch"] as const).flatMap((input) => ([["offer", ".remember label", REMEMBER, offered("a"), true],
    ["consent", ".permission-unseen", UNSEEN, big("a"), false]] as const).map(([name, label, on, first, remembered]): Row => (
    { name: `${input} on the label of the ${name}`, on, first, chosen: true, last: allow("a", remembered),
      run: async (d) => { const box = (await d.page.locator(label).boundingBox())!; d.at = { x: box.x + 80, y: box.y + box.height / 2 };
        await d.page.mouse.move(d.at.x, d.at.y); await HOLD[input].down(d); await HOLD[input].up(d); } }))),
  // The browser moves both ends of a near miss to the button.
  ...[2, 5].map((px): Row => ({ name: `a finger ${px} px below Allow`, sends: [allow("a")],
    run: async (d) => {
      const box = (await d.page.locator(ALLOW).boundingBox())!;
      d.at = { x: box.x + box.width / 2, y: box.y + box.height + px, radiusX: 12, radiusY: 12 };
      const targets = d.page.evaluate(() => new Promise<string[]>((resolve) => {
        const seen: string[] = [];
        for (const type of ["pointerdown", "click"]) window.addEventListener(type, (event) => {
          seen.push(`${type} ${(event.target as Element).closest("button")?.textContent}`);
          if (type === "click") resolve(seen);
        }, true);
      }));
      await d.wait(60); await d.touch("Start"); await d.touch("End");
      const got = await targets;
      if (got.join() !== "pointerdown Allow,click Allow") throw new Error(`targets ${got}`);
    } })),
]);

// A finger goes down at one place, the page moves, and it is lifted over a control.
const tap = async (d: Dock, selector: string) => {
  await d.aim(selector); await d.touch("Start"); await d.touch("End"); await d.wait(30);
};
async function slide(d: Dock, target: string, from?: string): Promise<void> {
  const end = await middle(d, target);
  const y = from ? (await middle(d, from)).y : end.y - 300;
  d.at = { x: end.x, y };
  const inside = await d.page.evaluate(({ x, y }) =>
    document.elementFromPoint(x, y)!.closest(".permission-dock") !== null, d.at);
  if (inside !== (from !== undefined)) throw new Error("the finger starts at a wrong place");
  await d.touch("Start");
  await d.page.locator(".permission-dock").evaluate((e: HTMLElement, by) => { e.style.translate = `0 ${by}px`; }, y - end.y);
  await d.wait(100);
  const clicked = d.page.evaluate(() => new Promise<string>((resolve) => {
    window.addEventListener("click", (e) => resolve((e.target as Element).closest(".allow, .deny, input")?.className ?? "nothing"), { capture: true, once: true });
    setTimeout(() => resolve("no click"), 500);
  }));
  await d.wait(30);
  await d.touch("End");
  const got = await clicked;
  if (got === "nothing" || got === "no click") throw new Error(`the browser clicked ${got}`);
  await d.page.locator(".permission-dock").evaluate((e: HTMLElement) => { e.style.translate = ""; });
}
for (const [name, target, first] of [["Allow", ALLOW, bash("a")], ["Deny", DENY, bash("a")],
  ["the session choice", REMEMBER, offered("a")], ["the consent", UNSEEN, big("a")]] as const) {
  const choice = target === REMEMBER || target === UNSEEN;
  const own = { on: target, first, ...(choice && { chosen: false }) };
  rows(`the page moves ${name} under a finger`, [
    { ...own, name: "begun on the log, nothing before", run: (d) => slide(d, target) },
    { ...own, name: "begun on the log, after a cancelled touch on it", run: async (d) => {
      await d.aim(target); await d.touch("Start"); await d.touch("Cancel"); await d.wait(30); await slide(d, target); } },
    { ...own, name: "begun on the log, after a touch on the text of the dock", run: async (d) => {
      // Both ends of an earlier touch in the dock are left behind.
      d.at = await middle(d, ".permission-tool"); await d.touch("Start"); await d.touch("End"); await d.wait(30); await slide(d, target); } },
    ...(choice ? [{ ...own, name: "begun on the log, after two taps on it",
      run: async (d: Dock) => { await tap(d, target); await tap(d, target); await slide(d, target); } }] : [
      { ...own, name: "begun on the log, after a tap on the input", run: async (d: Dock) => {
        await tap(d, "summary"); await slide(d, target); } },
      { ...own, name: "begun on the log, after a swipe from the input", run: async (d: Dock) => {
        await d.aim("summary"); await d.touch("Start");
        for (let i = 0; i < 8; i++) { d.at = { ...d.at, y: d.at.y - 15 }; await d.touch("Move"); }
        await d.touch("End"); await d.wait(30); await slide(d, target); } }]),
    { ...own, name: "begun on the text of the dock", run: (d) => slide(d, target, ".permission-tool") },
  ]);
}
