// Issue #2094: read-only panels below the reports of the state sheet.
import { expect, test, type Page } from "@playwright/test";
import { effectiveContrast } from "./contrast";

const agentId = "host.panel";
const catalogId = "https://github.com/sakuraiyuta/kaoiro/catalogs/panels/v1";

const panel = (
  agent: string, title: string, text: string, ...blocks: object[]
) => ({
  agent_id: agent, reported_at: "2026-12-29T00:05:00Z", revision: 1, title,
  text,
  surface: { version: "1.0", createSurface: { surfaceId: "panel", catalogId,
    components: [
      { id: "root", component: "Column",
        children: blocks.map((_, i) => `b${i + 1}`) },
      ...blocks.map((block, i) => ({ id: `b${i + 1}`, ...block })),
    ] } },
});

async function openSheet(
  page: Page, panels: object[], rows: object[] = [],
) {
  await page.route("**/session/**", route => route.fulfill({
    json: { ticket: "test", token: true, oauth: [] },
  }));
  await page.route("**/api/**", route => route.fulfill({ json: {} }));
  await page.routeWebSocket("**/client/websocket**", ws => {
    const send = (event: string, payload: object) => ws.send(JSON.stringify([
      null, null, "agents:lobby", event, { version: "0", ...payload },
    ]));
    ws.onMessage(raw => {
      const [join, ref, topic, event, payload] = JSON.parse(String(raw));
      ws.send(JSON.stringify([join, ref, topic, "phx_reply", { status: "ok",
        response: { matters: "v1", state_sheet: "v1", panels: "v1" } }]));
      if (event === "read_state_sheet") {
        send("state_sheet_snapshot", { room_id: payload.room_id,
          request_id: payload.request_id, target: "none:room:lobby",
          rows, panels });
      }
      if (event !== "phx_join") return;
      send("snapshot", { agents: { [agentId]: {
        version: "0", agent_id: agentId, state: "idle", type: "state_change",
        ts: "2026-12-29T00:00:00Z", display_name: "Panel peer",
        persona: { id: "mio", name: "Mio", sprite_set: "mio" },
      } } });
      send("hosts", { hosts: {} });
      send("matters_snapshot", { matters: [] });
    });
  });
  await page.goto("/");
  await page.locator(".sheet-toggle").click();
}

for (const width of [390, 1440]) for (const locale of ["ja", "en"]) {
  test(`read-only panels at ${width}px in ${locale}`, async ({ page }, info) => {
    const ja = locale === "ja";
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(value => localStorage.setItem("kaoiro:settings:v1",
      JSON.stringify({ locale: value })), locale);
    const title = ja ? "下書きの比較" : "Comparing the drafts";
    const word = "x".repeat(150);
    const stacked = `a${"\u0301".repeat(60)}`;
    await openSheet(page, [
      panel(agentId, title, "t",
        { component: "Text", text: `${ja ? "長い語" : "A long word"}: ${word}` },
        { component: "Text", text: "two    spaces" },
        { component: "Table",
          columns: ja ? ["案", "時間", "危険", "費用", "担当", "状態"]
            : ["Draft", "Time", "Risk", "Cost", "Owner", "State"],
          rows: [
            ["A", { mark: "plus", text: ja ? "短い" : "short" },
              { mark: "minus", text: "שלום עולם" }, stacked, "مرحبا", "—"],
            ["B", { mark: "equal", text: ja ? "同じ" : "same" }, "low", word,
              "Mio", "ok"],
          ] },
        { component: "Steps", items: [
          { state: "done", text: ja ? "案を出す" : "Draft" },
          { state: "active", text: ja ? "比べる" : "Compare", note: stacked },
          { state: "planned", text: "שלב אחרון" },
        ] }),
      { ...panel("host.other", "t", "Title: \"t\"\nText: \"<b>bold</b>\""),
        surface: { version: "2.0" } },
      { ...panel("host.third", "t", "a\u202Eb"), surface: {} },
    ]);
    const drawer = page.locator(".sheet-drawer");
    await expect(drawer.locator(".panel")).toHaveCount(3);
    // Spaces of a value show as written; the template adds no line break.
    const shown = (selector: string) => drawer.locator(selector).first()
      .evaluate((e) => (e as HTMLElement).innerText);
    expect(await drawer.getByText("two    spaces", { exact: true })
      .evaluate((e) => (e as HTMLElement).innerText)).toBe("two    spaces");
    expect(await shown("ol li")).toBe(`${ja ? "完了" : "Done"} ${
      ja ? "案を出す" : "Draft"}`);
    await expect(drawer.getByText(ja ? "表示専用" : "Read only").first())
      .toBeVisible();
    await expect(drawer.locator(".panel b, .panel a, .panel button"))
      .toHaveCount(0);
    await expect(drawer.getByText(ja ? /安全に表示できない/
      : /cannot be drawn safely/)).toBeVisible();
    // Only a table may scroll sideways, by keyboard, inside its frame.
    expect(await drawer.evaluate(d => d.scrollWidth <= d.clientWidth))
      .toBe(true);
    for (const frame of await drawer.locator(".panel").all()) {
      await expect(frame).toHaveCSS("overflow", "clip");
      expect(await frame.evaluate(f => f.scrollWidth <= f.clientWidth))
        .toBe(true);
    }
    for (const cell of await drawer.locator("th, td").all()) {
      await expect(cell).toHaveCSS("overflow", "clip");
      expect((await cell.boundingBox())!.width).toBeGreaterThan(90);
    }
    const shot = (name: string) => page.screenshot(
      { path: info.outputPath(`panels-${locale}-${width}-${name}.png`) });
    await shot("top");
    await drawer.locator("ol").scrollIntoViewIfNeeded();
    await shot("table");
    const table = drawer.getByRole("region", { name: title });
    await drawer.getByRole("button", { name: ja ? "閉じる" : "Close" }).focus();
    await page.keyboard.press("Tab");
    await expect(table).toBeFocused();
    // Six columns do not fit a phone; the wide sheet holds them all.
    if (width > 390) {
      expect(await table.evaluate(t => t.scrollWidth <= t.clientWidth))
        .toBe(true);
      return;
    }
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => table.evaluate(t => t.scrollLeft))
      .toBeGreaterThan(0);
  });
}

// Issue #2189: reports and panels share one quiet colour for small text.
test("every text of the sheet reaches 4.5 to 1", async ({ page }) => {
  await openSheet(page, [
    panel(agentId, "t", "t", { component: "Steps",
      items: [{ state: "planned", text: "step", note: "panel note" }] }),
  ], [{ agent_id: agentId, display_name: "Panel peer", revision: 1,
    reported_at: "2026-12-29T00:05:00Z", reached: "r", next: "n",
    course: [{ name: "finished", state: "done", note: "report note" }] }]);
  const drawer = page.locator(".sheet-drawer");
  // The two frame texts, a note of each part, and the rest by the same rule.
  for (const quiet of [drawer.locator(".panel .tag").first(),
    drawer.locator(".panel time"), drawer.getByText("panel note"),
    drawer.getByText("report note"), drawer.getByText("finished"),
    drawer.locator("dt").first(), drawer.locator(".matter")]) {
    await expect(quiet).toBeVisible();
  }
  for (const text of await drawer.locator(
    ":is(h2, h3, h5, p, span, time, dt, dd, li, bdi, small, button)").all()) {
    expect(await effectiveContrast(text), await text.innerText())
      .toBeGreaterThanOrEqual(4.5);
  }
});
