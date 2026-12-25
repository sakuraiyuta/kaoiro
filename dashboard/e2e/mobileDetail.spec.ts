// issue 1077: the detail view at 939px and narrower. Real touch input goes
// through CDP; test/flick.test.ts holds the finer cases of the flick itself.
import { expect, test, type CDPSession, type Page } from "@playwright/test";

test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 },
  contextOptions: { reducedMotion: "reduce" } }); // no box is read mid-expansion
const SMALL = "| a |\n|---|\n| 1 |";
const WIDE = ["c", "---", "value"].map((cell) => `|${`${cell}|`.repeat(16)}`).join("\n");
const TEXTS = [...Array(9).fill("a long reply. ".repeat(20)), `${SMALL}\n\n${SMALL}`, WIDE,
  `\`\`\`\n${"long code ".repeat(12)}\n\`\`\``, "the last reply is short"];
const agent = (index: number, state: string) => ({ version: "0", agent_id: `e2e-host.live-${index}`, state,
  type: "state_change", ts: "2026-12-01T10:00:00Z", display_name: `live ${index}`,
  persona: { id: "e2e", name: "E2E", sprite_set: "e2e" } });
const push = (page: Page, event: string, payload: unknown) => page.evaluate((detail) =>
  window.dispatchEvent(new CustomEvent("e2e:push", { detail })), [event, payload]);

async function open(page: Page, live = 3): Promise<void> {
  await page.goto(`/e2e/harness/index.html?view=app&live=${live}`);
  await page.locator(".card button.open").first().click();
  await push(page, "history", { agents: { "e2e-host.live-0": TEXTS.map((text, i) => ({
    ...agent(0, "idle"), type: "log", ts: `2026-12-01T09:00:${10 + i}Z`, seq: i + 1,
    payload: { kind: "assistant", text } })) } });
  await expect(page.locator(".log .table-scroll")).toHaveCount(3);
}
const box = (page: Page, selector: string): Promise<DOMRect> =>
  page.locator(selector).first().evaluate((el) => el.getBoundingClientRect().toJSON());

for (const [width, height, tall] of [[360, 740, 40], [390, 844, 40], [939, 800, 40], [844, 390, 36]] as const) {
  test(`${width}x${height}: the log is wide and nothing overlaps`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page);
    const [composer, handle] = [await box(page, ".composer"), await box(page, ".sheet .toggle")];
    for (const side of [await box(page, ".previous"), await box(page, ".next")]) {
      expect([side.height, side.y >= composer.bottom, side.bottom <= height]).toEqual([tall, true, true]);
      expect(side.right <= handle.x || side.x >= handle.right).toBe(true);
    }
    expect((await box(page, ".detail .log")).width).toBe(width - 64);
    expect(await page.locator(".detail .log").evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    await expect(page.locator(".pinned-slot-main")).toBeHidden();
    await push(page, "envelope", agent(1, "waiting_permission"));
    await expect(page.locator(".who-name")).toBeHidden();
    const who = await box(page, ".who");
    expect([who.width >= 62, who.height, who.right]).toEqual([true, 50, width - 32]);
    await page.getByRole("button", { name: "live 0 のゲージと状況", expanded: false }).click();
    const slot = await box(page, ".pinned-slot-main");
    expect([slot.y >= who.bottom, slot.bottom <= (await box(page, ".detail .log")).y]).toEqual([true, true]);
  });
}

test("940px keeps the side columns, the shown gauges and the table margins", async ({ page }) => {
  await page.setViewportSize({ width: 940, height: 800 });
  await open(page);
  await expect(page.locator(".who")).toBeHidden();
  await expect(page.locator(".pinned-slot-main")).toBeVisible();
  expect((await box(page, ".previous")).right).toBeLessThan((await box(page, ".detail .log")).x);
  const [first, second] = [await box(page, "table >> nth=0"), await box(page, "table >> nth=1")];
  expect(second.y - first.bottom).toBeCloseTo(6.4, 1);
});

type During = (page: Page, cdp: CDPSession) => Promise<unknown>;
async function swipe(page: Page, on: string, dx: number, dy = 0, during?: During): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const target = page.locator(on).last();
  await target.scrollIntoViewIfNeeded();
  const b = (await target.boundingBox())!;
  const send = (type: "touchStart" | "touchMove" | "touchEnd", k?: number) => cdp.send("Input.dispatchTouchEvent",
    { type, touchPoints: k === undefined ? [] : [{ x: (dx < 0 ? b.x + b.width - 12 : b.x + 12) + dx * k, y: b.y + 12 + dy * k }] });
  await send("touchStart", 0);
  for (let step = 1; step <= 10; step += 1) {
    await send("touchMove", step / 10);
    if (step === 3) await during?.(page, cdp);
  }
  await send("touchEnd");
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
}

const TEXT = ".log .msg p";
for (const [name, on, dx, dy, agentIndex, during, live] of [
  ["left on text", TEXT, -120, 20, 1], ["right on text", TEXT, 120, 0, 2], ["left on the top row", ".who", -120, 0, 1],
  ["too short", TEXT, -40, 0, 0], ["too slanted", TEXT, -80, 60, 0],
  ["from the header", "header .brand", 120, 0, 0], ["from a floating button", ".next", -120, 0, 0],
  ["the text leaves the page", TEXT, -150, 0, 0, (page) => page.locator(TEXT).last().evaluate((el) => el.remove())],
  ["the page zooms in", TEXT, -260, 0, 0, (_page, cdp) => cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1.5 })],
  ["the layout widens", TEXT, -200, 0, 0, (page) => page.setViewportSize({ width: 940, height: 844 })],
  ["no other agent", TEXT, -120, 0, 0, undefined, 1],
] as [string, string, number, number, number, During?, number?][]) {
  test(`flick: ${name}`, async ({ page }) => {
    await open(page, live);
    await swipe(page, on, dx, dy, during);
    await expect(page.locator(".who-name")).toHaveText(`live ${agentIndex}`);
  });
}

test("scrolling the log, code or a wide table does not switch", async ({ page }) => {
  await open(page);
  for (const on of [".log pre", ".log .table-scroll"]) {
    await swipe(page, on, -100);
    expect(await page.locator(on).last().evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  }
  const top = () => page.locator(".detail .log").evaluate((el) => el.scrollTop);
  const before = await top();
  await swipe(page, ".log pre", -70, 250);
  expect(await top()).toBeLessThan(before - 100); // the finger did scroll the log
  await expect(page.locator(".who-name")).toHaveText("live 0");
});
