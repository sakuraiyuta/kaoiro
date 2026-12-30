// Issue #2183: assignment tables of the state sheet in a real browser.
import { expect, test, type Locator, type Page } from "@playwright/test";
import shared from "../../protocol/fixtures/panels-v2.json" with
  { type: "json" };

const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const catalogId = "https://github.com/sakuraiyuta/kaoiro/catalogs/panels/v2";

// Twenty rows of five stages; `turn` changes the first cell and the titles.
// The title repeats every 7 turns, so turn 40 does not read like turn 0.
function panelOf(turn: number) {
  const first = turn % 2 ? { state: "stopped", reason: "返答待ち" }
    : { state: "done", at: "2026-12-28T01:00:00Z", source: "author" };
  const rows = range(20).map((r) => ({ key: `r${r}`, agent_id: "desk.writer",
    title: `作業 ${r} 版 ${turn % 7}`,
    cells: [first, null, null, null, null] }));
  return { agent_id: "desk.lead", revision: turn + 1, title: "作業の一覧",
    text: "t", reported_at: "2026-12-30T03:00:00Z",
    surface: { version: "1.0", createSurface: { surfaceId: "panel", catalogId,
      components: [
        { id: "root", component: "Column", children: ["b1"] },
        { id: "b1", component: "Assignments", rows,
          stages: range(5).map((i) => ({ key: `s${i}`, name: `段階${i}` })) },
      ] } } };
}

const member = (id: string, name: string) => ({
  version: "0", agent_id: id, state: "idle", type: "state_change",
  ts: "2026-12-30T00:00:00Z", display_name: name,
  persona: { id: "mio", name: "Mio", sprite_set: "mio" },
});

async function openSheet(
  page: Page, panel: object, { locale = "ja", width = 1440 } = {},
) {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript((value) => localStorage.setItem(
    "kaoiro:settings:v1", JSON.stringify({ locale: value })), locale);
  await page.route("**/session/**", (route) => route.fulfill({
    json: { ticket: "test", token: true, oauth: [] },
  }));
  await page.route("**/api/**", (route) => route.fulfill({ json: {} }));
  let send = (_event: string, _payload: object) => {};
  await page.routeWebSocket("**/client/websocket**", (ws) => {
    send = (event, payload) => ws.send(JSON.stringify([
      null, null, "agents:lobby", event, { version: "0", ...payload },
    ]));
    ws.onMessage((raw) => {
      const [join, ref, topic, event, payload] = JSON.parse(String(raw));
      ws.send(JSON.stringify([join, ref, topic, "phx_reply", { status: "ok",
        response: { matters: "v1", state_sheet: "v1", panels: "v1" } }]));
      if (event === "read_state_sheet") {
        send("state_sheet_snapshot", { room_id: payload.room_id,
          request_id: payload.request_id, target: "none:room:lobby",
          rows: [], panels: [panel] });
      }
      if (event !== "phx_join") return;
      send("snapshot", { agents: {
        "desk.writer": member("desk.writer", "書き手"),
      } });
      send("hosts", { hosts: {} });
      send("matters_snapshot", { matters: [] });
    });
  });
  await page.goto("/");
  await page.locator(".sheet-toggle").click();
  const drawer = page.locator(".sheet-drawer");
  const region = drawer.locator(".panel .scroll");
  await expect(region.locator("tbody tr").first()).toBeVisible();
  return { drawer, region, change: (row: object) => send("panel_changed",
    { room_id: "lobby", target: "none:room:lobby", removed: [], row }) };
}

// Presses ArrowRight until the region stops moving.
async function scrollToEnd(page: Page, region: Locator) {
  await region.focus();
  await expect.poll(async () => {
    await page.keyboard.press("ArrowRight");
    return region.evaluate((e) =>
      e.scrollWidth - e.clientWidth - Math.round(e.scrollLeft));
  }, { intervals: [10] }).toBeLessThanOrEqual(1);
  // Keyboard scrolling is smooth: wait until it has stopped.
  await expect.poll(async () => {
    const before = await region.evaluate((e) => e.scrollLeft);
    await page.waitForTimeout(100);
    return before === await region.evaluate((e) => e.scrollLeft);
  }).toBe(true);
}

for (const width of [390, 1440]) for (const locale of ["ja", "en"]) {
  test(`shared example at ${width}px in ${locale}`, async ({ page }, info) => {
    const ja = locale === "ja";
    const { drawer, region } = await openSheet(page, shared, { locale, width });
    await expect(region.locator("thead th")).toHaveText(ja
      ? ["作業", "担当", "Design", "Build", "Check"]
      : ["Work", "Agent", "Design", "Build", "Check"]);
    await expect(region.locator("tbody th")).toHaveText(["App", "Guide"]);
    await expect(drawer.locator(".legend li")).toHaveCount(5);
    expect(await drawer.evaluate((e) => e.scrollWidth <= e.clientWidth))
      .toBe(true);
    await page.screenshot(
      { path: info.outputPath(`assignments-${locale}-${width}.png`) });
  });
}

// At 320px the column would take more than 40% of the frame.
for (const [width, position] of [[390, "sticky"], [320, "static"]] as const) {
  test(`work column is ${position} at ${width}px`, async ({ page }) => {
    const { region } = await openSheet(page, panelOf(0), { width });
    const head = region.locator("tbody th").first();
    expect(await head.evaluate((e) => getComputedStyle(e).position))
      .toBe(position);
    // Focused by keyboard before and after, so the focus ring is the same.
    await region.focus();
    await page.keyboard.press("ArrowLeft");
    const [left, before] =
      [(await head.boundingBox())!.x, await head.screenshot()];
    await scrollToEnd(page, region);
    if (position === "static") {
      expect((await head.boundingBox())!.x).toBeLessThan(left);
      return;
    }
    expect((await head.boundingBox())!.x).toBeCloseTo(left, 0);
    // The same pixels: nothing scrolled behind it shows through.
    expect((await head.screenshot()).equals(before)).toBe(true);
  });
}

test("updates keep place and focus; a broken one is text", async ({ page }) => {
  const { drawer, region, change } =
    await openSheet(page, panelOf(0), { width: 390 });
  await scrollToEnd(page, region);
  await drawer.evaluate((e) => { e.scrollTop = 300; });
  const place = () => region.evaluate((e) => ({
    left: e.scrollLeft, top: e.closest(".sheet-drawer")!.scrollTop,
    row: e.querySelectorAll("tbody tr")[8]!.getBoundingClientRect().top,
    focused: document.activeElement === e,
  }));
  const before = await place();
  // A table that leaves the page, even for one frame, shows as a flash.
  await drawer.evaluate((e) => {
    (window as any).removed = 0;
    new MutationObserver((records) => {
      for (const node of records.flatMap((r) => [...r.removedNodes])) {
        if (node instanceof Element &&
            (node.matches("table") || node.querySelector("table")))
          (window as any).removed++;
      }
    }).observe(e, { childList: true, subtree: true });
  });
  for (const turn of range(40)) {
    change(panelOf(turn + 1));
    await page.waitForTimeout(25);
  }
  await expect(region.locator("tbody th").first()).toHaveText("作業 0 版 5");
  expect(await place()).toEqual(before);
  expect(await page.evaluate(() => (window as any).removed)).toBe(0);

  const broken = { ...panelOf(41), surface: {} };
  change(broken);
  await expect(drawer.locator(".panel table")).toHaveCount(0);
  await expect(drawer.locator(".panel .fallback")).toHaveText("t");
});
