// Issue #2183: assignment tables of the state sheet in a real browser.
import { expect, test, type Locator, type Page } from "@playwright/test";
import shared from "../../protocol/fixtures/panels-v2.json" with
  { type: "json" };

const catalogId = "https://github.com/sakuraiyuta/kaoiro/catalogs/panels/v2";
const at = "2026-12-28T01:00:00Z";
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const STATES = [
  { state: "done", at, source: "author" },
  { state: "active", at, source: "server" },
  { state: "stopped", reason: "返答待ち" },
  { state: "skipped", reason: "対象外" },
  null,
];

function panelOf(
  rows: object[], stages: number, extra: object[] = [], revision = 1,
) {
  const parts = [{ component: "Assignments",
    stages: range(stages).map((i) => ({ key: `s${i}`, name: `段階${i}` })),
    rows }, ...extra];
  return { agent_id: "desk.lead", revision, title: "作業の一覧", text: "t",
    reported_at: "2026-12-30T03:00:00Z",
    surface: { version: "1.0", createSurface: { surfaceId: "panel",
      catalogId, components: [
        { id: "root", component: "Column",
          children: parts.map((_, i) => `b${i + 1}`) },
        ...parts.map((part, i) => ({ id: `b${i + 1}`, ...part })),
      ] } } };
}

const row = (
  key: string, agent_id: string | null, cells: unknown[], title = `作業 ${key}`,
) => ({ key, title, agent_id, cells });

// 20 rows of 6 stages at the text limits, beside one of each basic part.
function largest() {
  const long = "あ".repeat(32);
  const rows = range(20).map((r) => row(`r${r}`, r % 3 ? "desk.writer" : null,
    range(6).map((s) => s % 2
      ? { state: "stopped", reason: long }
      : { state: "done", at, source: "author" }), long));
  return panelOf(rows, 6, [
    { component: "Text", text: "x".repeat(384) },
    { component: "Table", columns: ["a", "b", "c", "d", "e", "f"],
      rows: [range(6).map(() => "y".repeat(40))] },
    { component: "Steps", items: [{ state: "active", text: long }] },
  ]);
}

const member = (id: string, name: string) => ({
  version: "0", agent_id: id, state: "idle", type: "state_change",
  ts: "2026-12-30T00:00:00Z", display_name: name,
  persona: { id: "mio", name: "Mio", sprite_set: "mio" },
});
const roster = {
  "desk.lead": member("desk.lead", "まとめ役"),
  "desk.writer": member("desk.writer", "書き手"),
};

async function openSheet(
  page: Page, panel: object,
  { locale = "ja", width = 1440, font = 16 } = {},
) {
  await page.setViewportSize({ width, height: 900 });
  if (font !== 16) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Page.enable");
    await cdp.send("Page.setFontSizes", { fontSizes: { standard: font } });
  }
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
      send("snapshot", { agents: roster });
      send("hosts", { hosts: {} });
      send("matters_snapshot", { matters: [] });
    });
  });
  await page.goto("/");
  await page.locator(".sheet-toggle").click();
  const drawer = page.locator(".sheet-drawer");
  const frame = drawer.locator(".panel");
  const region = frame.locator(".scroll").first();
  await expect(region.locator("tbody tr").first()).toBeVisible();
  return { drawer, frame, region,
    push: (event: string, payload: object) => send(event, payload) };
}

const fits = (locator: Locator) =>
  locator.evaluate((e) => e.scrollWidth <= e.clientWidth);
const pinning = (region: Locator) => region.locator("tbody th").first()
  .evaluate((e) => getComputedStyle(e).position);
// Presses ArrowRight until the region stops moving.
async function scrollToEnd(page: Page, region: Locator) {
  await region.focus();
  await expect.poll(async () => {
    await page.keyboard.press("ArrowRight");
    return region.evaluate((e) =>
      e.scrollWidth - e.clientWidth - Math.round(e.scrollLeft));
  }, { intervals: [10] }).toBeLessThanOrEqual(1);
}

for (const width of [390, 1440]) for (const locale of ["ja", "en"]) {
  test(`shared example at ${width}px in ${locale}`, async ({ page }, info) => {
    const ja = locale === "ja";
    const { drawer, frame, region } = await openSheet(
      page, shared, { locale, width });
    await expect(region.locator("thead th")).toHaveText(ja
      ? ["作業", "担当", "Design", "Build", "Check"]
      : ["Work", "Agent", "Design", "Build", "Check"]);
    await expect(region.locator("tbody th")).toHaveText(["App", "Guide"]);
    await expect(region.locator("tbody tr").nth(1).locator("td").first())
      .toHaveText(ja ? "担当未定" : "Unassigned");
    await expect(frame.locator(".legend li")).toHaveCount(5);
    expect(await fits(drawer)).toBe(true);
    expect(await fits(frame)).toBe(true);
    await page.screenshot(
      { path: info.outputPath(`assignments-${locale}-${width}.png`) });
  });
}

for (const [width, font, pinned] of [
  [390, 16, "sticky"], [1440, 16, "sticky"],
  [390, 32, "static"], [1440, 32, "sticky"],
] as const) {
  const name = `largest table at ${width}px, ${font}px text`;
  test(name, async ({ page }, info) => {
    const { drawer, frame, region } = await openSheet(
      page, largest(), { width, font });
    await expect(region.locator("tbody tr")).toHaveCount(20);
    expect(await fits(drawer)).toBe(true);
    expect(await fits(frame)).toBe(true);
    // Pinned only while it takes at most 40% of the frame.
    expect(await pinning(region)).toBe(pinned);
    const head = region.locator("tbody th").first();
    const share = await head.evaluate((e) =>
      e.getBoundingClientRect().width / e.closest(".scroll")!.clientWidth);
    expect(share <= 0.4).toBe(pinned === "sticky");
    // Focused by keyboard before and after, so the focus ring is the same.
    await region.focus();
    await page.keyboard.press("ArrowLeft");
    const before = await head.screenshot();
    const left = (await head.boundingBox())!.x;
    await scrollToEnd(page, region);
    const last = region.locator("tbody tr").first().locator("td").last();
    const box = (await region.boundingBox())!;
    const end = (await last.boundingBox())!;
    expect(end.x + end.width).toBeLessThanOrEqual(box.x + box.width + 1);
    expect(await fits(drawer)).toBe(true);
    if (pinned === "sticky") {
      expect((await head.boundingBox())!.x).toBeCloseTo(left, 0);
      // The same pixels: nothing scrolled behind it shows through.
      expect((await head.screenshot()).equals(before)).toBe(true);
    } else {
      expect((await head.boundingBox())!.x).toBeLessThan(left);
    }
    await page.screenshot(
      { path: info.outputPath(`largest-${width}-${font}.png`) });
  });
}

// WCAG contrast of what was painted, read back from screenshot pixels. With
// `inner`, only the pixels within that share of the radius are counted.
async function painted(page: Page, target: Locator, pad = 0, inner = 0) {
  const box = (await target.boundingBox())!;
  const png = await page.screenshot({ clip: {
    x: Math.floor(box.x) - pad, y: Math.floor(box.y) - pad,
    width: Math.ceil(box.width) + 2 * pad,
    height: Math.ceil(box.height) + 2 * pad,
  } });
  return page.evaluate(async ({ data, inner }) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, image.width, image.height).data;
    const count = new Map<string, number>();
    for (let i = 0; i < pixels.length; i += 4) {
      const x = (i / 4) % image.width;
      const y = Math.floor(i / 4 / image.width);
      if (inner && Math.hypot(x + 0.5 - image.width / 2,
        y + 0.5 - image.height / 2) > inner * image.width / 2) continue;
      const key = `${pixels[i]},${pixels[i + 1]},${pixels[i + 2]}`;
      count.set(key, (count.get(key) ?? 0) + 1);
    }
    return [...count].sort((a, b) => b[1] - a[1])
      .map(([key, n]) => ({ rgb: key.split(",").map(Number), n }));
  }, { data: png.toString("base64"), inner });
}
const luminance = (rgb: number[]) => {
  const [r, g, b] = rgb.map((v) => v / 255).map((v) =>
    v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: number[], b: number[]) => {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high! + 0.05) / (low! + 0.05);
};

test("marks reach 3:1 and text 4.5:1 in pixels", async ({ page }) => {
  const rows = [row("a", null, STATES),
    row("b", "desk.writer", STATES.map(() => null))];
  const { frame } = await openSheet(page, panelOf(rows, 5),
    { width: 1440 });
  // Wide enough to hold every cell, so that no part is clipped away.
  await page.addStyleTag({ content: ".sheet-drawer{width:100vw!important}" });
  // The frame paints no background of its own: it is the drawer's.
  const background = await page.locator(".sheet-drawer").evaluate((e) =>
    getComputedStyle(e).backgroundColor.match(/\d+/g)!.map(Number));
  const measured: Record<string, number> = {};
  const record = (name: string, value: number) => {
    measured[name] = Math.min(measured[name] ?? Infinity, value);
  };

  for (const state of ["done", "active", "stopped", "skipped"]) {
    const mark = frame.locator(`td .mark.${state}`).first();
    // The commonest painted colour is the disc, or the ring.
    const body = (await painted(page, mark, 2)).find((c) =>
      contrast(c.rgb, background) > 1.5)!;
    record(`${state} mark`, contrast(body.rgb, background));
    // The sign inside a disc, against the disc.
    if (state !== "stopped") {
      record(`${state} sign`, Math.max(...(await painted(page, mark, 0, 0.75))
        .filter((c) => c.n >= 3).map((c) => contrast(c.rgb, body.rgb))));
    }
  }
  const texts = {
    title: "h5", heading: "thead th", work: "tbody th",
    owner: "tbody td > bdi", word: ".state > span", dash: "td .dash",
    time: ".detail time", reason: ".detail bdi", author: ".by-author",
    legend: ".legend li > span:last-child",
  };
  for (const [name, selector] of Object.entries(texts)) {
    const all = await frame.locator(selector).all();
    expect(all.length, name).toBeGreaterThan(0);
    for (const element of all) {
      const colours = await painted(page, element);
      record(name, Math.max(...colours.filter((c) => c.n >= 2)
        .map((c) => contrast(c.rgb, background))));
    }
  }
  console.log(Object.entries(measured)
    .map(([k, v]) => `${k} ${v.toFixed(2)}`).join(", "));
  for (const [name, value] of Object.entries(measured)) {
    expect(value, name).toBeGreaterThanOrEqual(
      / (mark|sign)$/.test(name) ? 3 : 4.5);
  }
});

test("updates and roster changes keep place and focus", async ({ page }) => {
  const rows = (turn: number) => range(20).map((r) => row(`r${r}`,
    "desk.writer", [STATES[(r + turn) % 2], null, null, null, null],
    `作業 ${r} 版 ${turn % 10}`));
  const { drawer, region, push } = await openSheet(
    page, panelOf(rows(0), 5), { width: 390 });
  await scrollToEnd(page, region);
  await drawer.evaluate((e) => { e.scrollTop = 300; });
  const place = () => region.evaluate((e) => {
    const drawer = e.closest(".sheet-drawer")!;
    return { left: e.scrollLeft, top: drawer.scrollTop,
      row: e.querySelectorAll("tbody tr")[8]!.getBoundingClientRect().top,
      focused: document.activeElement === e };
  });
  const before = await place();
  // Counts every time a table leaves the page, which would show as a flash.
  await drawer.evaluate((e) => {
    (window as any).removed = 0;
    (window as any).table = e.querySelector("table");
    new MutationObserver((records) => {
      for (const node of records.flatMap((r) => [...r.removedNodes])) {
        if (node instanceof Element &&
            (node.matches("table") || node.querySelector("table")))
          (window as any).removed++;
      }
    }).observe(e, { childList: true, subtree: true });
  });
  for (const turn of range(40)) {
    push("panel_changed", { room_id: "lobby", target: "none:room:lobby",
      removed: [], row: panelOf(rows(turn + 1), 5, [], turn + 2) });
    await page.waitForTimeout(25);
  }
  await expect(region.locator("tbody th").first()).toHaveText("作業 0 版 0");
  expect(await place()).toEqual(before);
  expect(await drawer.evaluate((e) => ({ removed: (window as any).removed,
    same: e.querySelector("table") === (window as any).table })))
    .toEqual({ removed: 0, same: true });

  const owner = region.locator("tbody tr").first().locator("td").first();
  await expect(owner).toHaveText("書き手");
  push("snapshot", { agents: { "desk.lead": roster["desk.lead"] } });
  await expect(owner).toHaveText("desk.writer");
  expect((await place()).focused).toBe(true);

  const broken = panelOf([{ ...rows(0)[0], url: "x" }], 5, [], 100);
  push("panel_changed", { room_id: "lobby", target: "none:room:lobby",
    removed: [], row: broken });
  await expect(drawer.locator(".panel table")).toHaveCount(0);
  await expect(drawer.locator(".panel .fallback")).toHaveText("t");
  push("panel_changed", { room_id: "lobby", target: "none:room:lobby",
    removed: [], row: { ...broken, revision: 101, text: "a\u202eb" } });
  await expect(drawer.locator(".panel")).toContainText("安全に表示できない");
});
