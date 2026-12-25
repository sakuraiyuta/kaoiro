// Issue #536, laid out by the browser: the mark on a card keeps to one line and
// keeps its count in view, and the list above the grid scrolls inside itself.
import { expect, test } from "@playwright/test";

const LONG = "e2e-host.a-partner-whose-identifier-is-far-longer-than-any-card-is-wide";
const row = (...participants: string[]) =>
  ({ participants, turns: 4, tokens: 900, started_at: "2026-12-25T05:00:00Z" });
const FRAMES = [
  ["open_conversations_snapshot", {
    version: "0",
    conversations: [
      row("e2e-host.live-0", LONG),
      ...Array.from({ length: 30 }, (_, i) => row("e2e-host.live-0", `e2e-host.live-${(i % 5) + 1}`)),
    ],
  }],
  ["status_line_snapshot", {
    version: "0",
    agents: { "e2e-host.live-0": {
      seq: 1, head: "WAITING: review | the layout", truncated: false, bytes: 28, updated_at: "2026-12-25T05:00:00Z",
    } },
  }],
];

for (const role of ["operator", "viewer"]) {
  test(`${role}: the mark and the list fit from 320 to 1280 px`, async ({ page }) => {
    await page.goto(`/e2e/harness/index.html?view=app&live=6&rooms=1&role=${role}`);
    const card = page.locator(".live-dashboard article").first();
    await expect(card).toBeVisible();
    await expect(page.locator(".open-conversations, .partners")).toHaveCount(0);
    await page.evaluate((frames) => {
      for (const detail of frames) window.dispatchEvent(new CustomEvent("e2e:push", { detail }));
    }, FRAMES);
    await expect(card.locator(".work-status")).toHaveText("レビューを待っている");
    await expect(card.locator(".partners")).toContainText("ほか 4");
    await page.locator(".open-conversations summary").click();
    await expect(page.locator(".open-conversations .list li")).toHaveCount(31);

    for (const [width, height] of [[320, 640], [360, 800], [940, 800], [1280, 800]] as const) {
      await page.setViewportSize({ width, height });
      const seen = await card.evaluate((article) => {
        const box = (selector: string) => article.querySelector(selector)!.getBoundingClientRect();
        const names = article.querySelector(".partners .names")!;
        const list = document.querySelector(".open-conversations .list")!;
        const grid = document.querySelector(".live-dashboard .agents")!.getBoundingClientRect();
        return {
          oneLine: box(".partners").height < 1.8 * box(".partners .names").height
            && names.getClientRects().length === 1 && box(".partners").height < 30,
          cut: names.scrollWidth > names.clientWidth,
          countInside: box(".partners > :last-child").right <= article.getBoundingClientRect().right,
          clear: box(".open").bottom <= box(".partners").top
            && box(".partners").bottom <= box(".status-line").top,
          listScrolls: list.scrollHeight > list.clientHeight
            && list.getBoundingClientRect().height <= 0.4 * window.innerHeight + 1,
          listInside: list.scrollWidth <= list.clientWidth && list.getBoundingClientRect().right <= grid.right + 1,
        };
      });
      expect(seen, `${width} px`).toEqual({
        oneLine: true, cut: true, countInside: true, clear: true, listScrolls: true, listInside: true,
      });
    }
  });
}
