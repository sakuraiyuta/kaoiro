import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { chromium, expect } from "@playwright/test";

const origin = process.env.BUNDLED_TEST_ORIGIN || "http://127.0.0.1:4000";
const name = process.env.BUNDLED_TEST_CONTAINER || "kaoiro-bundled-browser";
let ticket;
try {
  ticket = execFileSync("docker", ["exec", name, "/app/bin/kaoiro_server",
    "eval", "KaoiroServer.LaunchTicket.print!()"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim();
} catch {
  throw new Error("Could not obtain launch ticket");
}
if (!/^[A-Za-z0-9_-]{43}$/.test(ticket)) {
  throw new Error(`Invalid launch ticket length: ${ticket.length}`);
}
const info = JSON.parse(execFileSync("docker", ["exec", name, "/bin/sh", "-c",
  "cat /app/lib/kaoiro_server-*/priv/static/web/build-info.json"],
  { encoding: "utf8" }));
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome",
  headless: true, args: ["--no-sandbox"],
});
try {
  const context = await browser.newContext({ locale: "en-US" });
  const errors = [], violations = [], joins = [];
  const recordCsp = () => {
    document.addEventListener("securitypolicyviolation", e => {
      window.__cspViolations = [
        ...(window.__cspViolations || []), e.violatedDirective,
      ];
    });
  };
  await context.addInitScript(recordCsp);
  const web = await context.newPage();
  const observe = page => {
    page.on("console", m => {
      const path = new URL(m.location().url || origin, origin).pathname;
      const expected = ["/session/ticket", "/session/refresh"].includes(path) &&
        m.text().includes("status of 401");
      if (m.type() === "error" && !expected) errors.push(m.text()
        .replace(/ticket=[^&']+/g, "ticket=<redacted>"));
    });
    page.on("pageerror", e => errors.push(e.message));
    page.on("websocket", ws => {
      const pending = new Set();
      ws.on("framesent", frame => {
        const [joinRef, ref, topic, event] = JSON.parse(String(frame.payload));
        if (topic === "agents:lobby" && event === "phx_join") {
          pending.add(`${joinRef}:${ref}`);
        }
      });
      ws.on("framereceived", frame => {
        const [joinRef, ref, topic, event, payload] = JSON.parse(frame.payload);
        if (topic === "agents:lobby" && event === "phx_reply" &&
            joinRef === ref && pending.delete(`${joinRef}:${ref}`) &&
            payload.status === "ok") joins.push(page);
      });
    });
  };
  observe(web);
  await web.goto(`${origin}/?launch_ticket=${ticket}`);
  await web.getByText("Waiting room", { exact: true }).first().waitFor();
  assert.equal(new URL(web.url()).pathname, "/web/index.html");
  await web.waitForFunction(() =>
    window.performance.getEntriesByType("resource")
      .some(entry => entry.name.includes("/api/health")));
  const workers = await web.evaluate(() =>
    navigator.serviceWorker.getRegistrations());
  assert.equal(workers.length, 0);
  assert.equal(await web.evaluate(async () => {
    const image = new Image();
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4" +
      "2mP8/x8AAwMCAO+/aZ8AAAAASUVORK5CYII=";
    const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
    const loaded = await new Promise(resolve => {
      image.onload = () => resolve(true); image.onerror = () => resolve(false);
      image.src = url; document.body.append(image);
    });
    URL.revokeObjectURL(url);
    return loaded;
  }), true);
  await web.getByRole("button", { name: "Menu", exact: true }).click();
  await web.getByText("Client version", { exact: true }).waitFor();
  const webText = await web.locator("body").innerText();
  assert.ok(typeof info.version === "string" && info.version.length > 0);
  assert.ok(webText.includes(`Client version\n${info.version}\n`));
  assert.match(webText, /Server version\n2027\.1\.7(?:\n|$)/);
  const legacy = await context.newPage(); observe(legacy);
  const link = web.getByRole("link", { name: "Open the legacy dashboard" });
  assert.equal(await link.getAttribute("href"), "/index.html");
  await legacy.goto(origin + await link.getAttribute("href"));
  await legacy.getByText("connected", { exact: true }).first().waitFor();
  await legacy.waitForFunction(() =>
    document.querySelector("header button.settings-toggle"));
  await legacy.locator("header button.settings-toggle").click();
  await legacy.getByRole("link", { name: "Open kaoiro://agents" }).waitFor();
  assert.equal(await legacy.getByRole("link", { name: "Open kaoiro://agents" })
    .getAttribute("href"), "/web/index.html");
  await expect.poll(() => [web,legacy].every(p=> joins.includes(p))).toBe(true);
  violations.push(...await web.evaluate(() => window.__cspViolations || []));
  violations.push(...await legacy.evaluate(() => window.__cspViolations || []));
  assert.deepEqual(violations, []);
  assert.deepEqual(errors, []);
  legacy.on("dialog", dialog => dialog.accept());
  await legacy.keyboard.press("Escape");
  await legacy.locator("header button.logout").click();
  const loginHint = "Open kaoiro://agents from the trial launcher to log in.";
  await web.getByText(loginHint).waitFor();
  await legacy.getByText("Run the kaoiro launcher again to sign in.").waitFor();
  violations.push(...await web.evaluate(() => window.__cspViolations || []));
  violations.push(...await legacy.evaluate(() => window.__cspViolations || []));
  const priorJoins = joins.length;
  await web.reload(); await web.getByText(loginHint).waitFor();
  await legacy.reload();
  await legacy.getByText("Run the kaoiro launcher again to sign in.").waitFor();
  assert.equal(joins.length, priorJoins);
  violations.push(...await web.evaluate(() => window.__cspViolations || []));
  violations.push(...await legacy.evaluate(() => window.__cspViolations || []));
  const fresh = await browser.newContext({ locale: "en-US" });
  await fresh.addInitScript(recordCsp);
  const signedOut = await fresh.newPage(); observe(signedOut);
  await signedOut.goto(`${origin}/web/index.html`);
  await signedOut.getByText(loginHint).waitFor();
  assert.equal(joins.includes(signedOut), false);
  violations.push(...await signedOut.evaluate(()=>window.__cspViolations||[]));
  assert.deepEqual(violations, []);
  assert.deepEqual(errors, []);
  await fresh.close();
  console.log("Bundled browser flow passed");
} catch (error) {
  console.error(String(error).replaceAll(ticket || /$^/g, "<redacted>")
    .replace(/ticket=[^&'\s]+/g, "ticket=<redacted>"));
  process.exitCode = 1;
} finally {
  await browser.close();
}
