// Issue #805: the list of running work, at the widths it has to fit: a wide
// desktop, the narrowest one with a left column, and two phones (in the sheet).
import { expect, test } from "@playwright/test";

const DETAIL = "/e2e/harness/index.html?view=detail&deliveryPolicy=1";

for (const [width, height] of [[1600, 900], [1200, 900], [390, 844], [320, 568]] as const) {
  test(`${width}x${height}: 20 long rows stay in the column and leave the composer alone`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    const composer = page.locator(".composer");
    await page.goto(DETAIL);
    const without = await composer.boundingBox();
    expect(without).not.toBeNull();
    await page.goto(`${DETAIL}&runningTasks=20`);
    expect(await composer.boundingBox()).toEqual(without);

    const inSheet = width < 1199;
    if (inSheet) await page.locator(".sheet .handle .toggle").click();
    const list = page.locator(".running-tasks");
    const rows = list.locator("li");
    await expect(rows).toHaveCount(20);
    await expect(list).toBeVisible();

    const wide = await page
      .locator(inSheet ? "aside.status" : ".status-scroll")
      .evaluate((owner) =>
        [owner, ...owner.querySelectorAll(".running-tasks, .running-tasks *")]
          .filter((el) => el.scrollWidth > el.clientWidth)
          .map((el) => el.className || el.tagName));
    expect(wide).toEqual([]);
    const line = await list.locator("summary").evaluate((el) => el.clientHeight);
    const heights = await list.locator(".description").evaluateAll((all) => all.map((el) => el.clientHeight));
    expect(Math.round(Math.max(...heights) / line)).toBe(2);

    await rows.last().scrollIntoViewIfNeeded();
    await expect(rows.last()).toBeInViewport();
    await list.locator("summary").click();
    await expect(rows.last()).toBeHidden();
    await expect(page.getByRole("tablist")).toBeInViewport();
  });
}
