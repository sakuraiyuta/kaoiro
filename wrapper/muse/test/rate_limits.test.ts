import "../../../scripts/test/fixtures/test-isolation.mjs";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync }
  from "node:fs";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MuseRateLimitReader, signalGroup } from "../src/muse/rate_limits.js";

let root: string;
let exe: string;
const env = { ...process.env, SAMPLE: "", SIZE: "", MODE: "", PORT: "",
  MUSE_NO_AUTO_UPDATE: "0" };
const changed = vi.fn();
let reader: MuseRateLimitReader;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "muse-usage-"));
  exe = join(root, "muse");
  writeFileSync(exe, `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv.slice(2).join(" ") !== "usage --json") process.exit(2);
fs.appendFileSync("reads", String(process.pid) + "\\n");
const mode = process.env.MODE;
if (process.env.MUSE_NO_AUTO_UPDATE !== "1") process.exit(2);
if (mode === "background" || mode === "leader-first") {
  const member = require("node:child_process").spawn(process.execPath, ["-e", \`
    const fs = require("node:fs");
    process.on("SIGTERM", () => fs.writeFileSync("member-term", "yes"));
    const peer = require("node:net").connect(Number(process.env.PORT),
      "127.0.0.1", () => process.send("ready", () => {
        if (process.connected) process.disconnect();
        peer.write("ready");
      }));
    peer.on("close", () => process.exit());
  \`], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  member.on("message", () => {
    if (mode === "background") {
      process.stdout.write(process.env.SAMPLE, () => process.exit());
    }
  });
  if (mode === "leader-first") setInterval(() => {}, 1000);
} else if (mode === "error") process.exit(1);
else if (mode === "hang") {
  process.on("SIGTERM", () => fs.writeFileSync("term", "yes"));
  setTimeout(() => process.exit(1), 6000);
} else {
  process.stderr.write("e".repeat(256 * 1024));
  process.stdout.write(process.env.SAMPLE.padEnd(Number(process.env.SIZE)));
}
`, { mode: 0o700 });
  env.SIZE = "";
  env.MODE = "";
  env.SAMPLE = sample(0);
  reader = new MuseRateLimitReader(exe, root, env, changed);
  changed.mockClear();
});

afterEach(async () => {
  await reader.retire();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function sample(percent: number) {
  const weekly = { usedPercent: percent, resetsAtMs: 1999 };
  return JSON.stringify({ schemaVersion: 1, allowance: { weekly, window: weekly } });
}

it("coalesces and throttles; projects only the weekly fields on change", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(0);
  env.SIZE = "65536";
  const first = reader.read();
  expect(reader.read()).toBe(first);
  await first;
  expect(reader.snapshot).toEqual({ seven_day: { utilization: 0, resets_at: 1 } });
  clock.mockReturnValue(59_999);
  expect(reader.read()).toBeUndefined();
  clock.mockReturnValue(60_000);
  await reader.read();
  expect(changed).toHaveBeenCalledTimes(1);
  clock.mockReturnValue(120_000);
  env.SAMPLE = sample(100);
  await reader.read();
  expect(reader.snapshot?.seven_day.utilization).toBe(1);
  expect(changed).toHaveBeenCalledTimes(2);
});

it.each(["schema", "missing", "json", "overflow", "percent", "timestamp"])(
  "retains transient failures, clears %s", async (invalid) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    await reader.read();
    env.MODE = "error";
    clock.mockReturnValue(60_000);
    await reader.read();
    expect(reader.snapshot).toBeDefined();
    clock.mockReturnValue(359_999);
    expect(reader.read()).toBeUndefined();
    clock.mockReturnValue(360_000);
    env.MODE = "";
    if (invalid === "schema") env.SAMPLE = sample(0).replace('Version":1', 'Version":2');
    if (invalid === "missing") env.SAMPLE = sample(0).replace("weekly", "other");
    if (invalid === "json") env.SAMPLE = "{";
    if (invalid === "overflow") env.SIZE = "65537";
    if (invalid === "percent") env.SAMPLE = sample(101);
    if (invalid === "timestamp") env.SAMPLE = sample(0).replace("1999", "-1");
    await reader.read();
    expect(reader.snapshot).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(2);
  },
);

// issue #2246: an explicit null is an answer without a value, not a failure.
it.each([
  ["failed (exit)", { MODE: "error" }],
  ["failed (timeout)", { MODE: "hang" }, 300],
  ["failed (oversize)", { SIZE: "65537" }],
  ["failed (shape)", { SAMPLE: '{"schemaVersion":1}' }],
  ["failed (shape)", { SAMPLE: '{"schemaVersion":2,"allowance":null}' }],
  ["failed (shape)", { SAMPLE: '{"schemaVersion":1,"allowance":{"weekly":"MARKER"}}' }],
  ["returned no allowance", { SAMPLE: '{"schemaVersion":1,"allowance":null}' }],
  ["returned no allowance", { SAMPLE: '{"schemaVersion":1,"allowance":{"weekly":null}}' }],
  [undefined, {}],
])("reports once per process: %s (%#)", async (outcome, sample, deadlineMs = 20_000) => {
  const lines: string[] = [];
  const clock = vi.spyOn(Date, "now").mockReturnValue(0);
  reader = new MuseRateLimitReader(exe, root, Object.assign(env, sample), changed, deadlineMs,
    (line) => { lines.push(line); });
  await reader.read();
  clock.mockReturnValue(300_000);
  await reader.read();
  expect(lines).toEqual(outcome === undefined ? [] : [`muse: usage read ${outcome}`]);
  expect(readFileSync(join(root, "reads"), "utf8").trim().split("\n")).toHaveLength(2);
});

it.skipIf(process.platform === "win32")(
  "waits for TERM-resistant group cleanup before starting timeout backoff", async () => {
    reader = new MuseRateLimitReader(exe, root, env, changed, 800);
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    await reader.read();
    const before = reader.snapshot;
    expect(before).toBeDefined();
    env.MODE = "hang";
    clock.mockReturnValue(60_000);
    const read = reader.read();
    await vi.waitFor(() => expect(existsSync(join(root, "term"))).toBe(true),
      { timeout: 3_000 });
    clock.mockReturnValue(70_000);
    expect(reader.read()).toBe(read);
    await read;
    expect(reader.snapshot).toEqual(before);
    const pid = Number(readFileSync(join(root, "reads"), "utf8")
      .trim().split("\n").at(-1));
    expect(() => process.kill(-pid, 0)).toThrow();
    clock.mockReturnValue(369_999);
    expect(reader.read()).toBeUndefined();
    clock.mockReturnValue(370_000);
    env.MODE = "";
    await reader.read();
    expect(reader.snapshot).toBeDefined();
  },
);

it("rejects reserved signal targets before the OS call", () => {
  const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
  for (const pid of [undefined, -1, 0, 1, 0.5, NaN]) {
    expect(signalGroup(pid, "SIGTERM")).toBe(false);
  }
  expect(kill).not.toHaveBeenCalled();
  expect(signalGroup(42, 0)).toBe(true);
  expect(kill).toHaveBeenCalledWith(process.platform === "win32" ? 42 : -42, 0);
});

it.skipIf(process.platform === "win32").each(["background", "leader-first"])(
  "handles a surviving group member: %s", async (mode) => {
    const server = createServer();
    let member: Socket | undefined;
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw Error("missing port");
      env.PORT = String(address.port);
      env.MODE = mode;
      const connected = once(server, "connection");
      const reading = reader.read();
      member = (await connected)[0] as Socket;
      await once(member, "data");
      if (mode === "background") {
        await reading;
        expect(reader.snapshot).toEqual({
          seven_day: { utilization: 0, resets_at: 1 },
        });
        expect(member.destroyed).toBe(false);
        expect(existsSync(join(root, "member-term"))).toBe(false);
      } else {
        const closed = vi.fn();
        member.once("close", closed);
        await reader.retire();
        expect(existsSync(join(root, "member-term"))).toBe(true);
        await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce(),
          { timeout: 1500 });
      }
      expect(env.MUSE_NO_AUTO_UPDATE).toBe("0");
    } finally {
      member?.destroy();
      server.close();
    }
  },
);
