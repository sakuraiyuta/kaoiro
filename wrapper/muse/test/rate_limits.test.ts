import "../../../scripts/test/fixtures/test-isolation.mjs";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync }
  from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MuseRateLimitReader } from "../src/muse/rate_limits.js";

let root: string;
let exe: string;
const env = { ...process.env, SAMPLE: "", SIZE: "", MODE: "" };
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
if (mode === "error") process.exit(1);
if (mode === "hang") {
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

it.skipIf(process.platform === "win32")(
  "waits for TERM-resistant group cleanup before starting timeout backoff", async () => {
    env.MODE = "hang";
    reader = new MuseRateLimitReader(exe, root, env, changed, 800);
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    const read = reader.read();
    await vi.waitFor(() => expect(existsSync(join(root, "term"))).toBe(true),
      { timeout: 3_000 });
    clock.mockReturnValue(10_000);
    expect(reader.read()).toBe(read);
    await read;
    const pid = Number(readFileSync(join(root, "reads"), "utf8").trim());
    expect(() => process.kill(-pid, 0)).toThrow();
    clock.mockReturnValue(309_999);
    expect(reader.read()).toBeUndefined();
    clock.mockReturnValue(310_000);
    env.MODE = "";
    await reader.read();
    expect(reader.snapshot).toBeDefined();
  },
);
