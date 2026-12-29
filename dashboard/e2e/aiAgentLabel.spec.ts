// issue #2141: at 939px and below the status sheet is closed at first, so the
// bar names the agent as an AI. The sentence is read once whether the sheet is
// open or closed, and the face still sets the bar's height.
import { expect, test, type Page } from "@playwright/test";

const NOTICE = "This agent is an AI";

/** Copies of the sentence that a screen reader can reach: not display:none. */
const heard = (page: Page) =>
  page.evaluate((notice) =>
    [...document.querySelectorAll(".sr-only")].filter(
      (el) => el.textContent === notice && el.checkVisibility(),
    ).length, NOTICE);

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem("kaoiro:settings:v1", JSON.stringify({ locale: "en" })));
});

for (const width of [939, 390, 320]) {
  test(`${width}px: the bar says it, and it is read once`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/e2e/harness/index.html?view=detail");

    await expect(page.locator(".bar .who-ai")).toHaveText("AI agent");
    await expect(page.locator(".bar .who-ai")).toBeVisible();
    expect(await heard(page)).toBe(1);

    const height = async (selector: string) =>
      (await page.locator(selector).boundingBox())!.height;
    expect(await height(".detail .bar")).toBe(await height(".bar .who-face"));

    await page.locator(".sheet .handle .toggle").click();
    await expect(page.locator(".name-row .ai-label")).toBeVisible();
    expect(await heard(page)).toBe(1);
  });
}

test("1440px: the label beside the name is the one that is read", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/e2e/harness/index.html?view=detail");

  await expect(page.locator(".name-row .ai-label")).toBeVisible();
  await expect(page.locator(".bar .who-ai")).toBeHidden();
  expect(await heard(page)).toBe(1);
});
