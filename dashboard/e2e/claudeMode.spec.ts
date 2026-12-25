import { expect, test, type Page } from "@playwright/test";

const modes = ["default", "acceptEdits", "plan", "dontAsk", "auto", "bypassPermissions"];

async function useFixture(
  page: Page,
  engine: "claude-code" | "codex",
  extra: Record<string, unknown> = {},
): Promise<void> {
  await page.addInitScript(({ engine, extra }) => {
    let socket = window.WebSocket;
    Object.defineProperty(window, "WebSocket", {
      configurable: true,
      get: () => socket,
      set: (base: typeof WebSocket) => {
        socket = class extends base {
          constructor(url: string | URL, protocols?: string | string[]) {
            super(url, protocols);
            let handler: ((event: MessageEvent) => unknown) | null = null;
            Object.defineProperty(this, "onmessage", {
              configurable: true,
              get: () => (event: MessageEvent) => {
                const frame = JSON.parse(event.data);
                if (frame[3] === "snapshot") {
                  for (const agent of Object.values(frame[4].agents) as any[]) {
                    agent.ext = engine === "codex" ? {
                      engine: "codex",
                      permission: { sandbox: "workspace-write", approval: "never", enforcement: "os" },
                      effective: { sandbox: "workspace-write", network_access: false },
                      session_capabilities: { supports_attachments: false,
                        supports_user_input_dialog: true, supports_permission_switch: true },
                    } : {
                      engine: "claude-code", permission_mode: "bypassPermissions",
                      permission: { sandbox: "danger-full-access", approval: "never", enforcement: "mode" },
                      effective: { sandbox: "danger-full-access", permission_mode: "bypassPermissions" },
                      session_capabilities: { supports_attachments: true,
                        supports_user_input_dialog: true,
                        supports_permission_mode_switch: true },
                    };
                    agent.ext = { ...agent.ext, ...extra };
                  }
                }
                return handler?.({ ...event, data: JSON.stringify(frame) } as MessageEvent);
              },
              set: (value) => { handler = value; },
            });
          }
        } as typeof WebSocket;
      },
    });
  }, { engine, extra });
}

for (const locale of ["ja-JP", "en-US"]) {
  test.describe(locale, () => {
    test.use({ locale });
  for (const width of [320, 1199]) {
    test(`mode descriptions reachable at ${width}, ${locale}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await useFixture(page, "claude-code");
      await page.goto("/e2e/harness/index.html?view=app&live=2");
      await page.locator(".card").first().click();
      await expect(page.locator(".detail-navigation.with-switchers")).toBeVisible();
      if (width < 1199) await page.locator(".sheet .handle .toggle").click();
      const button = page.locator(".cc-perm-switch").first();
      await button.scrollIntoViewIfNeeded();
      const selectedDanger = button.locator(".mode-danger");
      await expect(selectedDanger).toHaveText(locale === "ja-JP" ? "(危険)" : "(dangerous)");
      await expect(selectedDanger).toHaveCSS("white-space", "nowrap");
      expect(await selectedDanger.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return range.getClientRects().length;
      })).toBe(1);
      await button.focus();
      await page.keyboard.press("Enter");
      const menu = page.locator(".mode-menu");
      await expect(menu).toBeVisible();
      for (const mode of modes) {
        const option = menu.getByRole("option").filter({ hasText: mode });
        await option.focus();
        const fits = await option.evaluate((el) => {
          const hint = el.querySelector(".axes-hint")!;
          const range = document.createRange();
          range.selectNodeContents(hint);
          const clips = [el, el.parentElement!, el.closest(".switch-menu")!,
            el.closest(".status-scroll")!, el.closest(".status")!];
          return [...range.getClientRects()].every((r) => clips.every((parent) => {
            const box = parent.getBoundingClientRect();
            return r.left >= box.left - 1 && r.right <= box.right + 1 &&
              r.top >= box.top - 1 && r.bottom <= box.bottom + 1;
          }));
        });
        expect(fits, mode).toBe(true);
      }
      const menuDanger = menu.getByRole("option")
        .filter({ hasText: "bypassPermissions" }).locator(".mode-danger");
      await expect(menuDanger).toHaveText(locale === "ja-JP" ? "(危険)" : "(dangerous)");
      await expect(menuDanger).toHaveCSS("white-space", "nowrap");
      expect(await menuDanger.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return range.getClientRects().length;
      })).toBe(1);
      await page.screenshot({ path: testInfo.outputPath(`detail-${width}-${locale}.png`) });
      await button.focus();
      await page.keyboard.press("Enter");
      await expect(menu).toHaveCount(0);
    });
    test(`launch descriptions reachable at ${width}, ${locale}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/e2e/harness/index.html?view=overlay&overlay=dialog");
      const select = page.locator("select").filter({ has: page.locator('option[value="bypassPermissions"]') });
      for (const mode of modes) {
        await select.selectOption(mode);
        const text = await select.locator(`option[value="${mode}"]`).textContent();
        const note = select.locator("xpath=../following-sibling::*[1]");
        await expect(note).toHaveText(text!.split(" — ")[1]!);
        expect(await note.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
      }
      await page.screenshot({ path: testInfo.outputPath(`launch-${width}-${locale}.png`) });
      await select.selectOption("");
      const note = select.locator("xpath=../following-sibling::*[1]");
      await expect(note).toContainText(locale === "ja-JP" ? "permission mode は" : "Permission mode sets");
    });
  }
  });
}

test("Codex sandbox menu remains absolutely positioned", async ({ page }) => {
  await page.setViewportSize({ width: 1199, height: 900 });
  await useFixture(page, "codex");
  await page.goto("/e2e/harness/index.html?view=app&live=2");
  await page.locator(".card").first().click();
  const row = page.locator(".cc-row").filter({ has: page.getByText("sandbox 変更", { exact: true }) });
  await row.locator("button").click();
  await expect(row.locator('[role="listbox"]')).toHaveCSS("position", "absolute");
});

// issue 1853: the model popover keeps one width for the full list and zero matches.
const longList = Array.from({ length: 57 }, (_, i) => ({
  value: i === 0 ? "default" : `grok-m${i}`,
  // One name wider than the 16rem popover, so a content-sized width would grow.
  display_name: i === 0 ? "Auto" : i === 5 ? "A very long model display name that exceeds sixteen rems" : `Model ${i}`,
}));

for (const locale of ["ja-JP", "en-US"]) {
  test.describe(`model filter popover, ${locale}`, () => {
    test.use({ locale });
    for (const width of [320, 1024, 1280]) {
      test(`popover keeps one width at ${width}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await useFixture(page, "claude-code", {
          model: "grok-m1",
          models: longList,
          session_capabilities: {
            supports_attachments: true,
            supports_user_input_dialog: true,
            supports_model_switch: true,
          },
        });
        await page.goto("/e2e/harness/index.html?view=app&live=2");
        await page.locator(".card").first().click();
        if (width < 1199) await page.locator(".sheet .handle .toggle").click();
        const row = page.locator(".cc-row").filter({
          has: page.locator("dt").getByText("model", { exact: true }),
        });
        await row.locator(".cc-switch").click();
        const popover = page.locator(".switch-popover");
        const field = popover.locator('input[type="search"]');
        await expect(field).toBeVisible();
        const full = (await popover.boundingBox())!;
        await field.fill("zzz");
        await expect(popover.locator('[role="status"]')).toBeVisible();
        const empty = (await popover.boundingBox())!;
        expect(empty.width).toBeCloseTo(full.width, 0);
        expect(full.x).toBeGreaterThanOrEqual(0);
        expect(full.x + full.width).toBeLessThanOrEqual(width);
        expect(empty.x + empty.width).toBeLessThanOrEqual(width);
        // Each opening focuses the field, including the second one.
        await row.locator(".cc-switch").click();
        await expect(popover).toHaveCount(0);
        await row.locator(".cc-switch").click();
        await expect(field).toBeFocused();
        // The popover stays inside the status column on desktop widths.
        const column = await page.locator(".status-scroll").first().boundingBox();
        if (column && width >= 1199) {
          expect(full.x + full.width).toBeLessThanOrEqual(column.x + column.width + 1);
        }
      });
    }
  });
}
