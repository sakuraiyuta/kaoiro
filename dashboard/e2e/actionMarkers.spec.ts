import { expect, test, type Page } from "@playwright/test";

const agentId = "host.marker";
const marker = (letter: string, reason: string) => ({
  id: letter.repeat(22), reason, updated_at: "2026-12-02T00:00:00Z",
});

test.use({ locale: "en-US" });

async function openDashboard(
  page: Page, operator: boolean, state = "idle", exchanges = false,
) {
  const sent: unknown[] = [];
  const cleared: unknown[] = [];
  const answer: { question?: object; reason?: string; hold?: boolean } = {};
  const answered: unknown[] = [];
  // Replies kept back while `answer.hold` is set; calling one delivers it.
  const held: (() => void)[] = [];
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
      const reply = () => ws.send(JSON.stringify([join, ref, topic, "phx_reply", {
        status: event.endsWith("_operator_question") && answer.reason ? "error" : "ok",
        response: event.endsWith("_operator_question") ? answer :
          { action_marker: "v1", action_marker_clear: "v1",
          ...(operator ? { operator_questions: "v1" } : {}),
          ...(exchanges ? { operator_question_exchanges: "v1" } : {}) },
      }]));
      if (answer.hold && event.endsWith("_operator_question")) held.push(reply);
      else reply();
      if (event === "instruction") sent.push(payload);
      if (event === "answer_operator_question") answered.push(payload);
      if (event === "clear_action_marker") cleared.push(payload);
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
  return { sent, cleared, first, answer, answered, held,
    send: (event: string, data: object) => send(event, data) };
}

// The lower edge of what the drawer shows: inside its border.
const innerBottom = (drawer: Element) =>
  drawer.getBoundingClientRect().top + drawer.clientTop + drawer.clientHeight;

// Opens the first of `count` questions and puts the lower edge of its Send
// button on the lower edge of the drawer, so that what is below the button is
// out of view whatever the fonts of the machine are. `toLowerEdge` does the
// same for another button. `css` styles the page before anything is placed.
async function readyToSend(page: Page, count: number,
  { css = "", matter }: { css?: string; matter?: object } = {}) {
  const dashboard = await openDashboard(page, true, "idle", true);
  await expect(page.locator(".marker-toggle")).toBeVisible();
  const rows = Array.from({ length: count }, (_, n) => ({
    id: `tall-${n}`, agent_id: agentId, state: "open", room_name: "Exhibit",
    revision: 1, asked_at: `2026-12-02T00:00:${String(n).padStart(2, "0")}Z`,
    content: {
      decision: `Which paper for poster ${n}?`,
      background: Array(30).fill("A line of background.").join("\n\n"),
      waiting: false, recommendation: "Matte", meanwhile: "Finish the legend.",
      options: [{ label: "Matte", description: "Less glare" },
        { label: "Glossy", description: "Vivid colours" }],
    },
    answer: null, delivery: null, withdraw_reason: null, matter,
  }));
  if (css) await page.addStyleTag({ content: css });
  dashboard.send("operator_questions_snapshot", { questions: rows });
  await page.locator(".marker-toggle").click();
  const drawer = page.locator(".marker-drawer");
  await drawer.locator(".summary").first().click();
  await drawer.getByRole("radio").first().check();
  const toLowerEdge = async (selector: string) => {
    const inner = await drawer.evaluate(innerBottom);
    await drawer.evaluate((d, { selector, inner }) => {
      const button = d.querySelector(selector)!.getBoundingClientRect();
      d.scrollTop += Math.ceil(button.bottom - inner);
    }, { selector, inner });
    // All but a fraction of a pixel: the offset snaps to whole pixels.
    await expect(drawer.locator(selector)).toBeInViewport({ ratio: 0.99 });
    await expect(drawer.locator(`${selector} + [role=status]`))
      .not.toBeInViewport();
  };
  await toLowerEdge(".answer");
  const notice = drawer.locator(".answer + [role=status]");
  const scrollTop = () => drawer.evaluate(d => Math.round(d.scrollTop));
  return { ...dashboard, rows, drawer, notice, scrollTop, toLowerEdge };
}

// Both ways of cutting lines must be caught, whatever the machine has.
for (const font of ["serif", "monospace"]) test.describe(`in ${font}`, () => {
  const css = `.marker-drawer, .marker-drawer * { font-family: ${font} !important; }`;

  for (const width of [390, 1440]) {
    test(`a refused answer shows its notice at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      const { answer, drawer, notice } = await readyToSend(page, 1, { css });
      answer.reason = "questions_unavailable";
      await drawer.locator(".answer").click();
      await expect(notice).toContainText("Question records");
      await expect(notice).toBeInViewport({ ratio: 1 });
      // No further than needed: the notice ends at the lower edge, give or take
      // the scroll margin and the snapping to whole pixels.
      const inner = await drawer.evaluate(innerBottom);
      const end = (await notice.boundingBox())!;
      expect(Math.abs(inner - end.y - end.height)).toBeLessThan(3);
    });

    test(`a saved answer stays in view at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      // Enough open questions that the answered one moves below the drawer.
      const { answer, drawer, rows } = await readyToSend(page, 20, { css });
      answer.question = { ...rows[0], state: "answered", delivery: "kept",
        answer: { option: 1, comment: null } };
      await drawer.locator(".answer").click();
      const saved = drawer.locator(".summary")
        .filter({ hasText: "Held for the agent" });
      await expect(saved).toBeInViewport({ ratio: 1 });
      await expect(saved).not.toBeFocused();
    });
  }

  test("a send refused for a rewritten question shows that line", async ({ page }) => {
    // A low drawer and large text: the head and the line do not both fit.
    await page.setViewportSize({ width: 390, height: 560 });
    const { answer, drawer } = await readyToSend(page, 1, {
      css: `${css} html { font-size: 32px; }`,
      matter: { id: "m", title: "W".repeat(64) },
    });
    await expect(drawer.locator(".rewritten")).not.toBeInViewport();
    answer.reason = "stale_revision";
    await drawer.locator(".answer").click();
    await expect(drawer.locator(".rewritten")).toBeInViewport({ ratio: 1 });
    await expect(drawer.locator(".summary")).not.toBeInViewport({ ratio: 1 });
  });

  // Another operator answered first: the card moves to the answered ones and has
  // no button any more, and what it says about this send is at its end.
  for (const first of ["reply", "change"]) {
    test(`an answer that came second says so in view, ${first} first`,
      async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 900 });
        const { answer, held, send, drawer, rows } =
          await readyToSend(page, 3, { css });
        const other = { ...rows[0], state: "answered", delivery: "kept",
          answer: { option: 2, comment: null } };
        answer.hold = true;
        answer.reason = "question_final";
        answer.question = other;
        await drawer.locator(".answer").click();
        if (first === "change") {
          send("operator_question_changed", { removed: [], question: other });
          await expect(drawer.locator(".answer")).toHaveCount(0);
        }
        held[0]!();
        await expect(drawer.getByText("Your answer was not saved."))
          .toBeInViewport({ ratio: 1 });
      });
  }

  test("a question back that came second says so in view", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    const { answer, drawer, rows, toLowerEdge } =
      await readyToSend(page, 3, { css });
    await drawer.locator(".ask-toggle").click();
    await drawer.locator("textarea[id^=ask-]").fill("Which size?");
    await toLowerEdge(".ask-send");
    answer.reason = "question_final";
    answer.question = { ...rows[0], state: "answered", delivery: "kept",
      answer: { option: 2, comment: null } };
    await drawer.locator(".ask-send").click();
    await expect(drawer.getByText("Your question back was not sent."))
      .toBeInViewport({ ratio: 1 });
  });

  test("a question asked back shows what became of it", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    const { answer, drawer, rows, notice, toLowerEdge } =
      await readyToSend(page, 20, { css });
    // A refused answer leaves its line on the card.
    answer.reason = "questions_unavailable";
    await drawer.locator(".answer").click();
    await expect(notice).toContainText("Question records");
    await drawer.locator(".ask-toggle").click();
    await drawer.locator("textarea[id^=ask-]").fill("Which size?");
    await toLowerEdge(".ask-send");
    await drawer.locator(".ask-send").click();
    await expect(drawer.locator(".ask-send + [role=status]"))
      .toBeInViewport({ ratio: 1 });
    delete answer.reason;
    answer.question = { ...rows[0], exchanges: [
      { text: "Which size?", reply: null, delivery: "kept" }] };
    await toLowerEdge(".ask-send");
    await drawer.locator(".ask-send").click();
    await expect(drawer.locator(".summary")
      .filter({ hasText: "Held for the agent" })).toBeInViewport({ ratio: 1 });
  });

  test("a line taller than the drawer is shown from its start", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 600 });
    const { answer, drawer, toLowerEdge } =
      await readyToSend(page, 1, { css: `${css} html { font-size: 40px; }` });
    await drawer.locator(".ask-toggle").click();
    await drawer.locator("textarea[id^=ask-]").fill("Which size?");
    await toLowerEdge(".ask-send");
    answer.reason = "ask_back_unsupported";
    await drawer.locator(".ask-send").click();
    const line = drawer.locator(".ask-send + [role=status]");
    await expect(line).toContainText("You cannot ask back now.");
    const height = await drawer.evaluate(d => d.clientHeight);
    expect((await line.boundingBox())!.height).toBeGreaterThan(height);
    const top = await drawer.evaluate(d =>
      d.getBoundingClientRect().top + d.clientTop);
    expect(Math.abs((await line.boundingBox())!.y - top)).toBeLessThan(3);
  });

  test("a change that arrives does not move the drawer", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const { send, drawer, rows, scrollTop } = await readyToSend(page, 3, { css });
    const before = await scrollTop();
    send("operator_question_changed", { removed: [], question: {
      ...rows[2], state: "answered", delivery: "kept",
      answer: { option: 1, comment: null },
    } });
    await expect(drawer.locator(".summary")
      .filter({ hasText: "Held for the agent" })).toHaveCount(1);
    expect(await scrollTop()).toBe(before);
  });

  test("a late reply leaves an operator who moved on", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const { answer, held, drawer, notice, scrollTop } = await readyToSend(page, 1, { css });
    answer.hold = true;
    answer.reason = "questions_unavailable";
    await drawer.locator(".answer").click();
    // The wait for the reply is shown at once.
    await expect(notice).toBeInViewport({ ratio: 1 });
    const before = await scrollTop();
    await drawer.hover();
    await page.mouse.wheel(0, -400);
    await expect.poll(scrollTop).toBe(before - 400);
    held[0]!();
    await expect(notice).toContainText("Question records");
    expect(await scrollTop()).toBe(before - 400);
  });
});

for (const width of [390, 1440]) for (const locale of ["ja", "en"]) {
  test(`operator questions at ${width}px in ${locale}`, async ({ page }, info) => {
    const ja = locale === "ja";
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(value => localStorage.setItem("kaoiro:settings:v1",
      JSON.stringify({ locale: value })), locale);
    const { send, answer } = await openDashboard(page, true);
    const toggle = page.locator(".marker-toggle");
    await expect(toggle).toBeVisible();
    send("action_marker_changed", { agent_id: agentId, markers: [] });
    const content = {
      decision: ja ? "どの用紙で印刷しますか？" : "Which paper should we print on?",
      background: ja ? "展示用の**地図**です。" : "The **map** is for an exhibition.",
      waiting: false, meanwhile: ja ? "凡例を整えます。" : "Finish the legend.",
      recommendation: ja ? "光沢なし" : "Matte", needed_by: "2027-01-15",
      cost_of_change: ja ? "色を再調整します。" : "Recheck the colours.",
      options: [
        { label: ja ? "光沢なし" : "Matte", description: ja ? "反射が少ない" : "Less glare" },
        { label: ja ? "光沢あり" : "Glossy", description: ja ? "鮮やかな色" : "Vivid colours" },
      ],
    };
    const q = { id: "paper", agent_id: agentId, state: "open", room_name: ja ? "展示" : "Exhibit",
      revision: 1, asked_at: "2026-12-02T00:00:00Z", content,
      answer: null, delivery: null, withdraw_reason: null };
    const snapshot = (...questions: object[]) => send("operator_questions_snapshot", { questions });
    snapshot(q);
    await expect(toggle).toContainText(ja ? "要対応 (1件)" : "Action needed (1)");
    await toggle.click();
    const drawer = page.locator(".marker-drawer");
    const summary = drawer.locator(".summary");
    const shot = async (name: string) => {
      expect(await drawer.evaluate(d => d.scrollWidth <= d.clientWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`questions-${locale}-${width}-${name}.png`) });
    };
    await summary.click();
    await drawer.getByRole("radio").first().check();
    await expect(drawer.getByRole("radio").first())
      .toHaveAccessibleDescription(content.options[0].description);
    await expect(drawer.locator(".answer")).toBeEnabled();
    await expect(drawer.locator(".untrusted-markdown strong")).toHaveCount(1);
    for (const control of [toggle, ...await drawer.locator("button,label").all()])
      expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await shot("options");
    await drawer.locator(".answer").scrollIntoViewIfNeeded();
    await shot("send");
    answer.reason = "questions_unavailable";
    await drawer.locator(".answer").click();
    const notice = drawer.locator(".answer + [role=status]");
    await expect(notice).toContainText(ja ? "利用できない" : "Question records");
    await expect(notice).toBeInViewport({ ratio: 1 });
    await shot("notice");
    delete answer.reason;
    answer.question = { ...q, state: "answered", delivery: "kept",
      answer: { option: 1, comment: null } };
    await drawer.locator(".answer").click();
    await expect(summary).toContainText(ja ? "預かり中" : "Held for the agent");
    await expect(drawer.locator(".answer")).toHaveCount(0);
    const title = { ...q, id: "title", content: { ...content, options: undefined, waiting: true,
      decision: ja ? "地図の表題は何にしますか？" : "What title should the map have?",
      recommendation: ja ? "街歩き" : "City walks", meanwhile: ja ? "表紙の制作" : "Cover design" } };
    snapshot(title);
    await expect(summary).toContainText(ja ? "表題" : "title");
    await summary.click();
    await expect(drawer.getByRole("radio")).toHaveCount(0);
    await drawer.locator("textarea").fill(ja ? "街歩きにします。" : "Use City walks.");
    await shot("comment");
    send("operator_question_changed", { removed: [], question: {
      ...title, state: "answered", delivery: "kept",
      answer: { option: null, comment: ja ? "旧市街" : "Old town" },
    } });
    const unsent = drawer.locator("textarea[readonly]");
    await expect(unsent).toHaveValue(ja ? "街歩きにします。" : "Use City walks.");
    await unsent.scrollIntoViewIfNeeded();
    await shot("unsent");
    const history = ["handed_over", "kept", "accepted", "impossible"].map((delivery, i) =>
      ({ ...q, id: String(i), state: "answered", delivery, answer: { option: 1, comment: null } }));
    snapshot(...history.reverse());
    await expect(summary).toHaveCount(4);
    await expect(drawer.locator("strong")).toHaveText(ja
      ? ["渡した (届いたか分からない)", "預かり中", "受け取った", "渡せない"]
      : ["Handed over (receipt unknown)", "Held for the agent", "Received", "Cannot deliver"]);
    await drawer.evaluate(d => d.scrollTop = d.querySelector("h3")!.offsetTop - 10);
    await shot("delivery");
    await summary.first().click();
    await drawer.getByText(ja ? /自分の質問を読んで/ : /read its own questions/).scrollIntoViewIfNeeded();
    await shot("receipt");
    snapshot({ ...q, state: "closed" }, { ...q, id: "withdraw", state: "withdrawn",
      withdraw_reason: ja ? "**印刷**を延期します。" : "**Printing** has been postponed." });
    await expect(summary).toHaveCount(2);
    await shot("closed");
    await summary.first().click();
    await expect(drawer.locator(".untrusted-markdown strong").last())
      .toHaveText(ja ? "印刷" : "Printing");
    await expect(drawer.locator(".answer")).toHaveCount(0);
    await drawer.locator(".untrusted-markdown strong").last().scrollIntoViewIfNeeded();
    await shot("withdrawn");
    snapshot({ ...q, id: "long", content: { ...content,
      background: "<img src=https://invalid.test/pixel>" + "x".repeat(500) } });
    await expect(summary).toHaveCount(1);
    await summary.click();
    await expect(drawer.locator("textarea")).toBeVisible();
    await expect(drawer.locator("img")).toHaveCount(0);
    expect(await drawer.evaluate(d => d.scrollWidth <= d.clientWidth)).toBe(true);
    send("operator_questions_snapshot", { unavailable: true });
    await expect(drawer.getByRole("alert")).toBeVisible();
    await shot("unavailable");
  });
}

for (const width of [390, 1440]) for (const locale of ["ja", "en"]) {
  test(`asking back at ${width}px in ${locale}`, async ({ page }, info) => {
    const ja = locale === "ja";
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(value => localStorage.setItem("kaoiro:settings:v1",
      JSON.stringify({ locale: value })), locale);
    const { send, answer } = await openDashboard(page, true, "idle", true);
    await expect(page.locator(".marker-toggle")).toBeVisible();
    send("action_marker_changed", { agent_id: agentId, markers: [] });
    const content = {
      decision: ja ? "どの用紙で印刷しますか？" : "Which paper should we print on?",
      background: ja ? "展示用の地図です。" : "The map is for an exhibition.",
      waiting: true, meanwhile: ja ? "印刷の準備" : "Preparing the print",
      recommendation: ja ? "光沢なし" : "Matte",
      options: [
        { label: ja ? "光沢なし" : "Matte", description: ja ? "反射が少ない" : "Less glare" },
        { label: ja ? "光沢あり" : "Glossy", description: ja ? "鮮やかな色" : "Vivid colours" },
      ],
    };
    const q = { id: "paper", agent_id: agentId, state: "open", room_name: null,
      revision: 1, asked_at: "2026-12-02T00:00:00Z", content,
      answer: null, delivery: null, withdraw_reason: null };
    send("operator_questions_snapshot", { questions: [q] });
    await page.locator(".marker-toggle").click();
    const drawer = page.locator(".marker-drawer");
    await drawer.locator(".summary").click();
    await drawer.getByRole("radio").first().check();
    await drawer.getByRole("textbox", { name: ja ? "回答文" : "Comment" })
      .fill(ja ? "展示の照明に合わせたいです。" : "It should suit the lighting.");
    const shot = async (name: string) => {
      expect(await drawer.evaluate(d => d.scrollWidth <= d.clientWidth)).toBe(true);
      for (const control of await drawer.locator("button,label").all())
        expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await page.screenshot({ path: info.outputPath(`asking-${locale}-${width}-${name}.png`) });
    };
    const toggle = drawer.getByRole("button",
      { name: ja ? "聞き返す" : "Ask back", exact: true });
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Tab");
    const field = drawer.getByRole("textbox",
      { name: ja ? "聞き返しの文" : "Your question back" });
    await expect(field).toBeFocused();
    const text = ja ? "展示する場所は屋内ですか？" : "Is the exhibition indoors?";
    await page.keyboard.type(text);
    await page.keyboard.press("Tab");
    const sendAsk = drawer.getByRole("button",
      { name: ja ? "聞き返しを送る" : "Send question back" });
    await expect(sendAsk).toBeFocused();
    await sendAsk.scrollIntoViewIfNeeded();
    await shot("open");
    const exchange = { text, delivery: "kept", reply: null };
    answer.question = { ...q, exchanges: [exchange] };
    await page.keyboard.press("Enter");
    await expect(drawer.getByRole("heading",
      { name: ja ? "agent の返事待ち" : "Waiting for the agent's reply" })).toBeVisible();
    await expect(page.locator(".marker-toggle"))
      .toContainText(ja ? "要対応 (0件)" : "Action needed (0)");
    await drawer.evaluate(d => d.scrollTop = 0);
    await shot("waiting");
    send("operator_question_changed", { removed: [], question: { ...q, revision: 2,
      content: { ...content, decision: ja ? "屋内の展示に使う用紙はどちらにしますか？"
        : "Which paper for the indoor exhibition?" },
      exchanges: [{ ...exchange, delivery: "accepted",
        reply: ja ? "屋内です。照明は天井だけです。" : "Yes, with ceiling lights only." }] } });
    const rewritten = drawer.getByText(ja ? "質問が書き直されました。"
      : "The question was rewritten.");
    await drawer.evaluate(d => d.scrollTop = 0);
    await expect(rewritten).toBeInViewport();
    // The selection is gone, the text is not.
    await expect(drawer.getByRole("radio").last()).toBeChecked();
    await expect(drawer.getByRole("textbox", { name: ja ? "回答文" : "Comment" }))
      .not.toHaveValue("");
    await shot("rewritten");
    await drawer.locator(".answer").scrollIntoViewIfNeeded();
    await shot("rewritten-answer");
  });
}

for (const width of [390, 1440]) for (const locale of ["ja", "en"]) {
  test(`ordering and matters at ${width}px in ${locale}`, async ({ page }, info) => {
    const ja = locale === "ja";
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(value => localStorage.setItem("kaoiro:settings:v1",
      JSON.stringify({ locale: value })), locale);
    const { send, answer, answered } = await openDashboard(page, true, "idle", true);
    await expect(page.locator(".marker-toggle")).toBeVisible();
    send("action_marker_changed", { agent_id: agentId, markers: [] });
    const content = {
      decision: ja ? "展示の順番はどうしますか？" : "In which order should we show them?",
      background: ja ? "3 つの地図を並べます。" : "Three maps go side by side.",
      waiting: true, meanwhile: ja ? "額装" : "Framing",
      recommendation: ja ? "古い順" : "Oldest first", order: true,
      options: ["1870", "1920", "1970"].map(year => ({
        label: ja ? `${year} 年の地図` : `The ${year} map`,
        description: ja ? "市街の中心" : "The city centre",
      })),
    };
    const q = { id: "maps", agent_id: agentId, state: "open", room_name: ja ? "展示" : "Exhibit",
      revision: 1, asked_at: "2026-12-02T00:00:00Z", content,
      matter: { id: "0b5c1c9e-0000-4000-8000-000000000001",
        title: ja ? "春の地図展の準備" : "Preparing the spring map show" },
      answer: null, delivery: null, withdraw_reason: null };
    send("operator_questions_snapshot", { questions: [q] });
    await page.locator(".marker-toggle").click();
    const drawer = page.locator(".marker-drawer");
    await drawer.locator(".summary").click();
    const boxes = drawer.getByRole("checkbox");
    const sendAnswer = drawer.locator(".answer");
    const shot = async (name: string) => {
      expect(await drawer.evaluate(d => d.scrollWidth <= d.clientWidth)).toBe(true);
      for (const control of await drawer.locator("button,label").all())
        expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await page.screenshot({ path: info.outputPath(`order-${locale}-${width}-${name}.png`) });
    };
    // By keyboard only: Space ticks, Tab moves to the next option.
    await boxes.first().focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Space");
    await expect(sendAnswer).toBeDisabled();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Space");
    await boxes.last().focus();
    await page.keyboard.press("Space");
    await expect(boxes.first()).toHaveAccessibleName(
      new RegExp(`^2\\. ${ja ? "1870" : "The 1870"}`));
    await expect(drawer.getByText(ja ? "3 件中 3 件に順番" : "3 of 3 placed"))
      .toBeVisible();
    await expect(sendAnswer).toBeEnabled();
    await boxes.first().scrollIntoViewIfNeeded();
    await shot("placed");
    const restart = drawer.getByRole("button",
      { name: ja ? "最初から" : "Start over" });
    await restart.focus();
    await page.keyboard.press("Enter");
    await expect(boxes.first()).not.toBeChecked();
    await expect(sendAnswer).toBeDisabled();
    for (const i of [2, 0, 1]) await boxes.nth(i).check();
    answer.question = { ...q, state: "answered", delivery: "kept",
      answer: { option: null, comment: null, order: [3, 1, 2] } };
    await sendAnswer.click();
    await expect(drawer.locator("ol li")).toHaveText(
      ["1970", "1870", "1920"].map(year => new RegExp(year)));
    expect(answered).toEqual([expect.objectContaining(
      { order: [3, 1, 2], knows_order: true })]);
    await drawer.locator("ol").scrollIntoViewIfNeeded();
    await shot("answered");
    // Two options of one name, and another operator answering first.
    const twins = { ...q, id: "twins", content: { ...content, options: [
      { label: ja ? "地図" : "Map", description: ja ? "市街の中心" : "The city centre" },
      { label: ja ? "地図" : "Map", description: ja ? "港の周り" : "The harbour" },
    ] } };
    send("operator_questions_snapshot", { questions: [twins] });
    await drawer.locator(".summary").click();
    for (const i of [0, 1]) await boxes.nth(i).check();
    answer.reason = "question_final";
    answer.question = { ...twins, state: "answered", delivery: "kept",
      answer: { option: null, comment: null, order: [2, 1] } };
    await sendAnswer.click();
    await expect(drawer.locator("ol")).toHaveCount(2);
    await expect(drawer.locator("ol li").first())
      .toContainText(ja ? "(選択肢 2)" : "(option 2)");
    await drawer.locator("ol").last().scrollIntoViewIfNeeded();
    await shot("twins");
    delete answer.reason;
    const history = Array.from({ length: 21 }, (_, i) => ({ ...q, id: `h${i}`,
      state: "closed", matter: i % 2 ? null : { ...q.matter, title: null } }));
    send("operator_questions_snapshot", { questions: history });
    await expect(drawer.locator(".summary")).toHaveCount(20);
    await drawer.evaluate(d => d.scrollTop = 0);
    await shot("matters");
    const more = drawer.getByRole("button",
      { name: ja ? "さらに表示" : "Show more" });
    await more.scrollIntoViewIfNeeded();
    await shot("more");
    await more.click();
    await expect(drawer.locator(".summary")).toHaveCount(21);
  });
}

for (const width of [420, 1440]) {
  test(`a send keeps the markers and the operator clears one at ${width}px`,
    async ({ page }, info) => {
      await page.setViewportSize({ width, height: 900 });
      const { sent, cleared, first, send } = await openDashboard(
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
        action_marker_ids: [], text: "answer",
      }]);
      await expect(page.locator(".composer-markers li")).toHaveCount(3);
      await expect(badge).toBeVisible();

      await badge.click();
      const target = drawer.getByRole("listitem").filter({ hasText: rows[1]!.reason });
      const clear = target.getByRole("button", { name: "Clear" });
      let asked = "";
      page.once("dialog", dialog => { asked = dialog.message(); void dialog.dismiss(); });
      await clear.click();
      expect(asked).toContain("Marker peer");
      expect(asked).toContain(rows[1]!.reason);
      expect(cleared).toEqual([]);

      page.once("dialog", dialog => void dialog.accept());
      await clear.click();
      await expect.poll(() => cleared).toEqual([
        { version: "0", agent_id: agentId, id: rows[1]!.id },
      ]);
      await page.screenshot({ path: info.outputPath(`marker-clear-${width}.png`) });
      await expect(drawer.getByRole("listitem")).toHaveCount(3);
      await expect(page.locator(".marker-toggle")).toHaveText("Action needed (3)");
      send("action_marker_changed", { agent_id: agentId, markers: [rows[0], rows[2]] });
      await expect(drawer.getByRole("listitem")).toHaveCount(2);
      await expect(target).toHaveCount(0);
      await expect(page.locator(".marker-toggle")).toHaveText("Action needed (2)");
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

test("an offline marker can be cleared and retains its peer detail link", async ({ page }) => {
  const { cleared, first } = await openDashboard(page, true, "disconnected");
  await page.getByRole("button", { name: "Action needed (1)" }).click();
  const drawer = page.getByRole("dialog", { name: "Action needed" });
  await expect(drawer.getByText("Offline", { exact: true })).toBeVisible();
  page.once("dialog", dialog => void dialog.accept());
  await drawer.getByRole("button", { name: "Clear" }).click();
  await expect.poll(() => cleared).toEqual([
    { version: "0", agent_id: agentId, id: first.id },
  ]);
  await drawer.getByRole("button", { name: "Marker peer" }).click();
  await expect(drawer).toHaveCount(0);
  await expect(page.locator("section.detail")).toBeVisible();
});

const capabilities = {
  supports_attachments: true, supports_user_input_dialog: true,
};
const permission = { pending_permission: { request_id: "p-1", tool_name: "Bash" } };
const question = {
  pending_question: {
    request_id: "q-1",
    questions: [{
      question: "Which one?", header: "Pick", multiSelect: false,
      options: [{ label: "First", description: "" }, { label: "Second", description: "" }],
    }],
  },
};
const envelope = (id: string, name: string, ext: object, type = "state_change") => ({
  version: "0", agent_id: id, type, state: "waiting_question",
  ts: "2026-12-16T00:00:00Z", display_name: name, payload: {}, ext,
  persona: { id: "mio", name: "Mio", sprite_set: "mio" },
});

// `state` is what the server holds; every join gets the current one.
async function openRequests(page: Page, state: {
  agents: Record<string, object>; requests: object; markers: object;
}) {
  const sent: { event: string; payload: unknown }[] = [];
  let live: { close: () => Promise<void>; send: (data: string) => void } | null = null;
  const send = (event: string, payload: object) => live!.send(JSON.stringify([
    null, null, "agents:lobby", event, { version: "0", ...payload },
  ]));
  await page.route("**/session/**", route => route.fulfill({
    json: { ticket: "test", token: true, oauth: [] },
  }));
  await page.route("**/api/**", route => route.fulfill({ json: {} }));
  await page.routeWebSocket("**/client/websocket**", ws => {
    live = ws;
    ws.onMessage(raw => {
      const [join, ref, topic, event, payload] = JSON.parse(String(raw));
      ws.send(JSON.stringify([join, ref, topic, "phx_reply", {
        status: "ok", response: { action_marker: "v1", action_marker_clear: "v1" },
      }]));
      if (event !== "phx_join") {
        if (event !== "heartbeat") sent.push({ event, payload });
        return;
      }
      send("snapshot", { agents: state.agents });
      send("hosts", { hosts: {} });
      send("action_marker_snapshot", { agents: state.markers, requests: state.requests });
    });
  });
  await page.goto("/");
  return { sent, send, drop: () => live!.close() };
}

for (const width of [420, 1440]) {
  test(`a listed request opens its dialog at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const both = "host.both";
    const other = "host.other";
    const state = {
      agents: {
        [both]: envelope(both, "Both peer",
          { ...question, session_capabilities: capabilities }),
        [other]: envelope(other, "Other peer", permission),
      } as Record<string, object>,
      requests: {
        [both]: [{ kind: "question" }],
        [other]: [{ kind: "later" }, { kind: "permission" }],
      } as Record<string, object>,
      markers: { [both]: [marker("a", "a manual reason")] },
    };
    const { sent, send, drop } = await openRequests(page, state);
    const badge = page.locator(".marker-toggle");
    const drawer = page.getByRole("dialog", { name: "Action needed" });
    const questionDock = page.locator(".question-dock");
    const permissionDock = page.locator(".permission-dock");
    const open = async (name: string, label: string) => {
      await badge.click();
      await drawer.getByRole("listitem").filter({ hasText: label })
        .getByRole("button", { name }).click();
      await expect(drawer).toHaveCount(0);
    };

    await expect(badge).toHaveText("Action needed (3)");
    await badge.click();
    await expect(drawer.getByRole("listitem")).toHaveText([
      /^\s*Both peer\s+Waiting for an answer\s*$/,
      /^\s*Other peer\s+Waiting for permission\s*$/,
      /a manual reason/,
    ]);
    await expect(drawer.getByRole("button", { name: "Clear" })).toHaveCount(1);
    await page.screenshot({ path: info.outputPath(`requests-drawer-${width}.png`) });
    await page.keyboard.press("Escape");

    await open("Other peer", "Waiting for permission");
    await expect(permissionDock).toBeVisible();
    await expect(questionDock).toHaveCount(0);
    await open("Both peer", "Waiting for an answer");
    await expect(questionDock).toBeVisible();
    await expect(permissionDock).toHaveCount(0);

    // A rejected instruction: the stored envelope loses its capabilities.
    state.agents[both] = envelope(both, "Both peer", question, "instruction_rejected");
    send("envelope", state.agents[both]!);
    await expect(page.locator("label.attach")).toHaveClass(/attach-disabled/);
    await expect(questionDock).toBeVisible();

    // A new connection starts from the server's current list.
    await drop();
    await expect(badge).toHaveCount(0);
    await expect(badge).toHaveText("Action needed (3)", { timeout: 20_000 });
    await open("Both peer", "Waiting for an answer");
    await expect(questionDock).toBeVisible();
    await page.screenshot({ path: info.outputPath(`requests-question-${width}.png`) });
    await questionDock.getByRole("radio").first().check();
    await questionDock.locator("button:not(.dock-min)").first().click();
    await expect.poll(() => sent).toMatchObject([{
      event: "question_response",
      payload: { agent_id: both, request_id: "q-1", answers: { "Which one?": "First" } },
    }]);

    // Answered: the row leaves with the server's events, the marker stays.
    send("action_marker_changed", {
      agent_id: both, markers: state.markers[both], requests: [],
    });
    send("envelope", envelope(both, "Both peer", { session_capabilities: capabilities }));
    await expect(questionDock).toHaveCount(0);
    await expect(badge).toHaveText("Action needed (2)");
  });
}

for (const width of [420, 1440]) {
  test(`a listed recovery stays usable after a rejection at ${width}px`,
    async ({ page }, info) => {
      await page.setViewportSize({ width, height: 900 });
      const codex = "host.codex";
      const grok = "host.grok";
      const pair = { sandbox: "workspace-write", network_access: false };
      const control = {
        permission_control: {
          revision: 3, requested: pair, status: "unknown",
          constraints: { approval: "never", enforcement: "os" },
          reason: "observation_unavailable",
          submitted: { revision: 3, requested: pair, execution_id: "e-3" },
        },
      };
      const gate = { reason: "awaiting_server_next", revision: 3, step: "spawn" };
      const axes = { sandbox: { max: "workspace-write" }, network_access: { max: false } };
      const switchable = {
        ...capabilities, supports_permission_switch: true, permission_switch_axes: axes,
      };
      const row = { kind: "permission_recovery", switch_axes: axes };
      const state = {
        agents: {
          [codex]: envelope(codex, "Codex peer",
            { engine: "codex", session_capabilities: switchable, ...control }),
          [grok]: envelope(grok, "Grok peer", {
            engine: "grok", session_capabilities: switchable,
            permission_gate: { ...gate, status: "blocked", since: "2026-12-16T00:00:00Z" },
          }),
        } as Record<string, object>,
        requests: {
          [codex]: [{ ...row, engine: "codex" }],
          [grok]: [{ ...row, engine: "grok", gate }],
        } as Record<string, object>,
        markers: {},
      };
      const { sent, send, drop } = await openRequests(page, state);
      const badge = page.locator(".marker-toggle");
      const drawer = page.getByRole("dialog", { name: "Action needed" });
      const dock = page.locator(".permission-dock");
      const open = async (name: string) => {
        await badge.click();
        await drawer.getByRole("button", { name }).click();
        await expect(drawer).toHaveCount(0);
      };

      await expect(badge).toHaveText("Action needed (2)");
      await badge.click();
      await expect(drawer.getByRole("listitem")).toHaveText([
        /^\s*Codex peer\s+Permission settings\s*$/,
        /^\s*Grok peer\s+Permission settings\s*$/,
      ]);
      await expect(drawer.getByRole("button", { name: "Clear" })).toHaveCount(0);
      await page.screenshot({ path: info.outputPath(`recovery-drawer-${width}.png`) });
      await page.keyboard.press("Escape");

      // A rejected instruction: only the carried control is left of the report.
      state.agents[codex] = envelope(codex, "Codex peer", control, "instruction_rejected");
      state.agents[grok] = envelope(grok, "Grok peer", {}, "instruction_rejected");
      await open("Codex peer");
      send("envelope", state.agents[codex]!);
      send("envelope", state.agents[grok]!);
      await expect(page.locator("label.attach")).toHaveClass(/attach-disabled/);
      await expect(dock).toBeVisible();

      // A new connection starts from the server's current list.
      await drop();
      await expect(badge).toHaveCount(0);
      await expect(dock).toHaveCount(0);
      await expect(badge).toHaveText("Action needed (2)", { timeout: 20_000 });
      await page.screenshot({ path: info.outputPath(`recovery-codex-${width}.png`) });
      await dock.locator(".allow").click();
      await expect.poll(() => sent).toMatchObject([
        { event: "set_permission", payload: { agent_id: codex, ...pair } },
      ]);

      await open("Grok peer");
      await expect(dock).toContainText("rev 3: awaiting_server_next (spawn)");
      if (width === 420) await page.locator(".sheet .handle .toggle").click();
      await page.locator(".cc-perm-switch").click();
      const options = page.locator(".cc-perm-switchbox [role=option]");
      await expect(options).toHaveCount(3);
      await expect(options.filter({ hasText: "danger-full-access" })).toBeDisabled();
      await page.screenshot({ path: info.outputPath(`recovery-grok-${width}.png`) });
      await options.filter({ hasText: "read-only" }).click();
      await expect.poll(() => sent.slice(1)).toMatchObject([
        { event: "set_permission", payload: { agent_id: grok, sandbox: "read-only" } },
      ]);

      // Applied: the rows leave with the server's events.
      send("action_marker_changed", { agent_id: codex, markers: [], requests: [] });
      send("action_marker_changed", { agent_id: grok, markers: [], requests: [] });
      await expect(badge).toHaveText("Action needed (0)");
      await expect(dock).toHaveCount(0);
      await expect(page.locator(".cc-perm-switch")).toHaveCount(0);
    });
}

test("a question without dialog support has neither a row nor a dialog", async ({ page }) => {
  const id = "host.unsupported";
  await openRequests(page, {
    agents: { [id]: envelope(id, "Plain peer", {
      ...question,
      session_capabilities: { ...capabilities, supports_user_input_dialog: false },
    }) },
    requests: {}, markers: { [id]: [marker("a", "a manual reason")] },
  });
  await expect(page.locator(".marker-toggle")).toHaveText("Action needed (1)");
  await page.locator(".marker-toggle").click();
  const drawer = page.getByRole("dialog", { name: "Action needed" });
  await expect(drawer.getByRole("listitem")).toHaveCount(1);
  await drawer.getByRole("button", { name: "Plain peer" }).click();
  await expect(page.locator("form.instruct")).toBeVisible();
  await expect(page.locator(".question-dock")).toHaveCount(0);
});

for (const ja of [false, true]) {
  test.describe(ja ? "ja" : "en", () => {
    test.use({ locale: ja ? "ja-JP" : "en-US" });
    test("session permission scope and live request binding", async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      const ids = {
        one: "00000000-1234-4321-8000-000000000001",
        two: "00000000-1234-4321-8000-000000000002",
        three: "00000000-1234-4321-8000-000000000003",
        four: "00000000-1234-4321-8000-000000000004",
        five: "00000000-1234-4321-8000-000000000005",
      };
      const value = "npm run <img src=x>".padEnd(500, "x");
      const prefix = { tool: "Bash", match: "prefix", value };
      const directory = { tool: "Read", match: "directory", value: "/data" };
      const request = (request_id: keyof typeof ids, allows?: object[]) => ({
        ...envelope(agentId, "Child request", { pending_permission: {
          request_id, tool_name: "Bash", input: { command: "npm run build" },
          ...(allows && { remember: {
            id: ids[request_id], scope: "session", allows,
          } }),
        } }), state: "waiting_permission",
      });
      const { send, sent } = await openRequests(page, {
        agents: { [agentId]: request("one") }, markers: {},
        requests: { [agentId]: [{ kind: "permission" }] },
      });
      await page.locator(".marker-toggle").click();
      await page.getByRole("dialog").getByRole("button", {
        name: "Child request",
      }).click();
      const dock = page.locator(".permission-dock");
      const box = dock.getByRole("checkbox");
      const allow = dock.locator(".allow");
      // Allow waits after a request appears and after each press.
      const pressAllow = async () => {
        await expect(allow).toHaveAttribute("aria-disabled", "false");
        await allow.click();
      };
      const deny = dock.locator(".deny");
      await expect(dock).toBeVisible();
      const once = await dock.innerText();
      await expect(box).toHaveCount(0);
      const update = (key: keyof typeof ids, ...items: object[]) =>
        send("envelope", request(key, items));
      update("one", prefix, directory);
      await expect(box).not.toBeChecked();
      await expect(allow).toHaveText(ja ? "許可" : "Allow");
      await expect(dock.locator(".remember label")).toHaveText(ja
        ? "この session では次から聞かない"
        : "Do not ask again in this session");
      await expect(dock.locator(".remember p")).toHaveText(ja ? [
        "この agent と、その手伝いの agent の全部に効きます。",
        "下の項目は、1 つずつ別に許可されます。",
        "Monitor にも、長い命令の一部として現れた時にも効きます。",
        "渡す入力 (ヒアドキュメントや pipe) の中身は、プログラムの時も限定しません。",
      ] : [
        "Applies to this agent and all of its helper agents.",
        "Each item below is allowed on its own.",
        "Also applies to Monitor, and when the command is part of a longer line.",
        "Input given to the command (a here-document or a pipe) is not limited, even when it is a program.",
      ]);
      const list = dock.locator(".remember li");
      await expect(list).toHaveText(ja ? [
        value + " で始まる命令 (後ろに何が付いても)",
        "/data の下を読む事 (cat などの命令でも)",
      ] : [
        "Commands that begin with " + value + ", whatever follows",
        "Reading anything under /data, also with commands such as cat",
      ]);
      await expect(dock.locator("img")).toHaveCount(0);
      expect(await list.first().locator("code").textContent()).toBe(value);
      const scroll = dock.locator(".permission-scroll");
      expect(await scroll.evaluate(e => e.scrollWidth <= e.clientWidth))
        .toBe(true);
      const right = await dock.locator(".remember")
        .evaluate(e => e.getBoundingClientRect().right);
      expect(right).toBeLessThanOrEqual(await dock.locator(".dock-min")
        .evaluate(e => e.getBoundingClientRect().left));
      await box.check();
      await expect(allow).toHaveText(ja ? "許可して、次から聞かない"
        : "Allow and do not ask again");
      await allow.scrollIntoViewIfNeeded();
      const handle = page.locator(".handle:visible").first();
      const bottom = await allow.evaluate(b => b.getBoundingClientRect().bottom);
      expect(bottom).toBeLessThanOrEqual(
        await handle.evaluate(h => h.getBoundingClientRect().top));
      await pressAllow();
      const decisions = () => sent.filter(d => d.event === "permission_decision")
        .map(d => d.payload);
      const base = { agent_id: agentId, version: "0", request_id: "one" };
      const one = { ...base, allow: true, remember: ids.one };
      await expect.poll(decisions).toEqual([one]);
      // An acknowledged relay may have been ignored by the wrapper.
      await box.uncheck();
      await pressAllow();
      await box.check();
      await deny.click();
      const first = [one, { ...base, allow: true }, { ...base, allow: false }];
      await expect.poll(decisions).toEqual(first);
      const exact = "node  script";
      update("two", { tool: "Bash", match: "exact", value: exact });
      await expect(list).toHaveText([
        (ja ? "この命令: " : "This command: ") + exact,
      ]);
      expect(await list.locator("code").innerText()).toBe(exact);
      await expect(box).toHaveAccessibleDescription(ja
        ? /この agent .*この命令: node script/
        : /Applies to this agent .*This command: node script/);
      await expect(box).not.toBeChecked();
      await box.check();
      await pressAllow();
      const two = { ...one, request_id: "two", remember: ids.two };
      await expect.poll(decisions).toEqual([...first, two]);
      update("one", prefix, directory);
      await expect(list).toHaveCount(2);
      await expect(box).not.toBeChecked();
      await box.check();
      await pressAllow();
      await expect.poll(decisions).toEqual([...first, two, one]);
      update("three", { tool: "WebFetch", match: "domain", value: "a.test" });
      await expect(list).toHaveText([ja ? "a.test の page を取得する事" : "Fetching pages on a.test"]);
      await expect(dock.locator(".remember p")).toHaveCount(2);
      update("four", { tool: "WebSearch", match: "any" });
      await expect(list).toHaveText([ja ? "Web 検索の全部" : "Every web search"]);
      update("five", directory, { tool: "unknown", match: "any" });
      await expect(box).toHaveCount(0);
      expect(await dock.innerText()).toBe(once);
    });
  });
}
