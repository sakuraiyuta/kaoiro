import { expect, test, type Page } from "@playwright/test";

const agentId = "host.marker";
const marker = (letter: string, reason: string) => ({
  id: letter.repeat(22), reason, updated_at: "2026-12-02T00:00:00Z",
});

test.use({ locale: "en-US" });

async function openDashboard(page: Page, operator: boolean, state = "idle") {
  const sent: unknown[] = [];
  let send: (event: string, payload: object) => void = () => {};
  const first = marker("a",
    "<img src=https://invalid.test/pixel>".padEnd(512, "x"));
  await page.route("**/session/**", route => route.fulfill({
    json: { ticket: "test", token: true, oauth: [] },
  }));
  await page.route("**/api/**", route => route.fulfill({ json: {} }));
  await page.routeWebSocket("**/client/websocket**", ws => {
    send = (event, payload) => ws.send(JSON.stringify([
      null, null, "agents:lobby", event, { version: "0", ...payload },
    ]));
    ws.onMessage(raw => {
      const [join, ref, topic, event, payload] = JSON.parse(String(raw));
      ws.send(JSON.stringify([join, ref, topic, "phx_reply", {
        status: "ok", response: { action_marker: "v1" },
      }]));
      if (event === "instruction") sent.push(payload);
      if (event !== "phx_join") return;
      send("snapshot", { agents: {
        [agentId]: {
          version: "0", agent_id: agentId, state, type: "state_change",
          ts: "2026-12-02T00:00:00Z", display_name: "Marker peer",
          persona: { id: "mio", name: "Mio", sprite_set: "mio" },
        },
      } });
      if (operator) send("hosts", { hosts: {} });
      send("action_marker_snapshot", { agents: { [agentId]: [first] } });
    });
  });
  await page.goto("/");
  return { sent, first, send: (event: string, data: object) => send(event, data) };
}

for (const width of [420, 1440]) {
  test(`operator sees and sends the rendered marker IDs at ${width}px`,
    async ({ page }, info) => {
      await page.setViewportSize({ width, height: 900 });
      const { sent, first, send } = await openDashboard(
        page, true, "waiting_permission",
      );
      await expect(page.getByRole("button", { name: "Action needed (1)" }))
        .toBeVisible();
      const rows = [first, marker("b", "b".repeat(512)),
        marker("c", "c".repeat(512))];
      send("action_marker_changed", { agent_id: agentId, markers: rows });
      const badge = page.getByRole("button", { name: "Action needed (3)" });
      await expect(badge).toBeVisible();
      await expect(page.locator(".action-markers")).toContainText(first.reason);
      await expect(page.locator(".action-markers li")).toHaveCount(3);
      await expect(page.locator(".action-markers li").first())
        .toHaveCSS("text-overflow", "ellipsis");
      await page.screenshot({ path: info.outputPath(`marker-card-${width}.png`) });
      await badge.click();
      const drawer = page.getByRole("dialog", { name: "Action needed" });
      await expect(drawer).toContainText(first.reason);
      await expect(drawer.locator("img")).toHaveCount(0);
      await page.screenshot({ path: info.outputPath(`marker-drawer-${width}.png`) });
      await page.keyboard.press("Escape");
      await expect(badge).toBeFocused();
      await badge.click();
      const row = drawer.getByRole("listitem").filter({ hasText: first.reason });
      await row.getByRole("button", { name: "Marker peer" }).click();
      await expect(page.locator(".composer-markers")).toContainText(first.reason);
      const composer = page.locator("form.instruct textarea");
      await composer.fill("answer");
      await composer.press("Control+Enter");
      await expect.poll(() => sent).toMatchObject([{
        action_marker_ids: rows.map(row => row.id), text: "answer",
      }]);
    });
}

test("viewer does not show marker data injected on its socket", async ({ page }) => {
  const { first, send } = await openDashboard(page, false);
  await expect(page.getByText("Marker peer").first()).toBeVisible();
  send("action_marker_changed", { agent_id: agentId, markers: [first],
    raised_id: first.id });
  await expect(page.getByRole("button", { name: /Action needed/ })).toHaveCount(0);
  await expect(page.getByText(first.reason)).toHaveCount(0);
});

test("an offline marker retains its peer detail link", async ({ page }) => {
  await openDashboard(page, true, "disconnected");
  await page.getByRole("button", { name: "Action needed (1)" }).click();
  const drawer = page.getByRole("dialog", { name: "Action needed" });
  await expect(drawer.getByText("Offline", { exact: true })).toBeVisible();
  await drawer.getByRole("button", { name: "Marker peer" }).click();
  await expect(drawer).toHaveCount(0);
  await expect(page.locator("section.detail")).toBeVisible();
});
