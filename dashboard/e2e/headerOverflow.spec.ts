// issue 1908: the app header must not run past a narrow viewport. Every
// header control stays inside the viewport, and the page has no sideways
// scroll, for both roles, both locales, the lobby and the agent detail.
import { expect, test, type Page } from "@playwright/test";

const widths = [320, 360, 390, 414, 768, 940, 1099];
const locales = ["ja", "en"] as const;
const roles = ["operator", "viewer"] as const;

async function measure(page: Page) {
  return page.evaluate(() => {
    const header = document.querySelector<HTMLElement>("header")!;
    const visible = (el: Element) => getComputedStyle(el).display !== "none";
    // Strip chips scroll inside the strip, so only the strip box is checked.
    const controls = [
      ...header.querySelectorAll<HTMLElement>("button, p.conn, .brand, nav.agent-strip"),
    ].filter((el) => visible(el) && (el.tagName === "NAV" || !el.closest("nav.agent-strip")));
    const offscreen = controls
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.left < -0.5 || r.right > innerWidth + 0.5;
      })
      .map((el) => el.className || el.tagName);
    return {
      sideways: document.documentElement.scrollWidth - innerWidth,
      headerHeight: Math.round(header.getBoundingClientRect().height),
      offscreen,
    };
  });
}

for (const locale of locales) {
  for (const role of roles) {
    for (const view of ["lobby", "detail"] as const) {
      test(`header fits narrow and desktop-range widths: ${locale} ${role} ${view}`, async ({ page }) => {
        await page.addInitScript(
          (l) => localStorage.setItem("kaoiro:settings:v1", JSON.stringify({ locale: l })),
          locale,
        );
        await page.setViewportSize({ width: 1200, height: 800 });
        await page.goto(`/e2e/harness/index.html?view=app&live=8&role=${role}`);
        await page.locator("article.card").first().waitFor();
        if (role === "operator") await page.locator("button.marker-toggle").waitFor();
        if (view === "detail") {
          await page.locator("article.card .open").first().click();
          await page.locator("nav.agent-strip").waitFor();
        }
        for (const width of widths) {
          await page.setViewportSize({ width, height: 800 });
          const result = await measure(page);
          expect(result.sideways, `sideways scroll at ${width}px`).toBeLessThanOrEqual(0);
          expect(result.offscreen, `controls outside at ${width}px`).toEqual([]);
        }
      });
    }
  }
}

// Many agents in the detail view with a room folder opened or closed: the
// strip grows and squeezes the controls unless the session keeps its width.
for (const locale of locales) {
  for (const folderOpen of [true, false]) {
    test(`header stays inside the viewport with many agents at 1280px: ${locale} ${folderOpen ? "folder open" : "folder closed"}`, async ({ page }) => {
      await page.addInitScript(
        (l) => localStorage.setItem("kaoiro:settings:v1", JSON.stringify({ locale: l })),
        locale,
      );
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto("/e2e/harness/index.html?view=app&rooms=1&live=90&stripScenario=");
      await page.locator(".live-dashboard .agents button.open").first().click();
      await expect(page.locator(".agent-strip")).toBeVisible();
      const group = page.locator('[data-strip-key="room:r-review"]');
      const folder = group.locator(".room-toggle");
      await folder.click();
      await expect(folder).toHaveAttribute("aria-expanded", "true");
      if (!folderOpen) {
        await folder.click();
        await expect(group.locator(".strip-reveal")).toBeHidden();
      }
      const result = await measure(page);
      expect(result.sideways, "sideways scroll at 1280px").toBeLessThanOrEqual(0);
      expect(result.offscreen, "controls outside at 1280px").toEqual([]);
    });
  }
}
