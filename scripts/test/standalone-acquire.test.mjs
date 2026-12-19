import "./fixtures/test-isolation.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const source = fileURLToPath(new URL("../../standalone/runner/acquire.mjs", import.meta.url));
const bytes = Buffer.from('#!/bin/sh\nprintf called > "$TMPDIR/executed"\n');
const hash = value => createHash("sha256").update(value).digest("hex");

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "momo-acquire-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const code = join(dir, "code");
  const root = join(dir, "root");
  mkdirSync(code);
  copyFileSync(source, join(code, "acquire.mjs"));
  const pin = { version: "2.0.21", url: "https://vendor.invalid/grok",
    size: bytes.length, sha256: hash(bytes) };
  const fakePins = "export const antigravityPins = {};\n" +
    "export const antigravityReleaseUrl = \"https://vendor.invalid/release\";\n";
  writeFileSync(join(code, "acquire-pins.mjs"),
    `export const grokPins = { ${process.arch}: ${JSON.stringify(pin)} };\n` + fakePins);
  const preload = join(code, "fake-vendor.mjs");
  writeFileSync(preload, `
import { mkdirSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
const fake = JSON.parse(process.env.FAKE_VENDOR);
if (fake.corruptCopy) registerHooks({resolve(specifier, context, next) {
  if (specifier === "node:fs/promises" && !context.parentURL.endsWith("fake-fs.mjs")) {
    return {url: new URL("./fake-fs.mjs", import.meta.url).href, shortCircuit: true};
  }
  return next(specifier, context);
}});
globalThis.fetch = async url => {
  if (fake.failure) return new Response("missing", {status: 404});
  if (fake.noBody && url.endsWith(".sha256")) {
    return {ok: true, body: null, text: async () => fake.checksum};
  }
  if (url.endsWith(".sha256")) return new Response(fake.checksum + "  grok\\n",
    {status: fake.checksumStatus || 200});
  if (fake.race) {
    const destination = join(fake.root, "engines", "grok-2.0.21-linux-${process.arch}");
    mkdirSync(join(destination, "payload"), {recursive: true});
    writeFileSync(join(destination, "payload", "original"), "other writer");
  }
  return new Response(Buffer.from(fake.bytes, "base64"));
};
`);
  writeFileSync(join(code, "fake-fs.mjs"), `
export { chmod, lstat, mkdir, mkdtemp, readdir, readlink, rename, rm } from "node:fs/promises";
import { copyFile as copy, writeFile } from "node:fs/promises";
export async function copyFile(from, to) {
  await copy(from, to);
  await writeFile(to, Buffer.alloc(${bytes.length}));
}
`);
  const dest = join(root, "engines", `grok-2.0.21-linux-${process.arch}`);
  const payload = join(dest, "payload");
  function run(options = {}, args = ["install", "--root", root, "--engine", "grok"]) {
    const fake = { root, checksum: hash(bytes), bytes: bytes.toString("base64"),
      ...options };
    const result = spawnSync(process.execPath, ["--import", preload,
      join(code, "acquire.mjs"), ...args], {
      encoding: "utf8", env: { ...process.env, FAKE_VENDOR: JSON.stringify(fake),
        TMPDIR: dir },
    });
    assert.equal(existsSync(join(dir, "executed")), false);
    return result;
  }
  return { root, code, dest, payload, run, fakePins };
}

test("verified acquisition and offline revalidation", t => {
  const f = fixture(t);
  assert.equal(f.run().status, 0);
  assert.deepEqual(readFileSync(join(f.payload, "original")), bytes);
  assert.deepEqual(readFileSync(join(f.payload, "bin", "grok")), bytes);
  assert.equal(f.run({ failure: true }).status, 0);
});

test("vendor checksum matching altered bytes does not override the pin", t => {
  const f = fixture(t);
  const altered = Buffer.from("altered vendor executable");
  const r = f.run({ checksum: hash(altered), bytes: altered.toString("base64") });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Vendor checksum differs/);
  assert.equal(existsSync(f.dest), false);
});

test("bad downloaded bytes and fetch failures leave no placement", t => {
  for (const bad of [{ bytes: Buffer.from("bad").toString("base64") },
    { failure: true }]) {
    const f = fixture(t);
    assert.notEqual(f.run(bad).status, 0);
    assert.equal(existsSync(f.dest), false);
  }
});

test("saved original missing or different refuses reuse without deleting tree", t => {
  for (const missing of [true, false]) {
    const f = fixture(t);
    assert.equal(f.run().status, 0);
    const original = join(f.payload, "original");
    if (missing) rmSync(original);
    else writeFileSync(original, Buffer.alloc(bytes.length));
    const r = f.run();
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Saved original differs from pin/);
    assert.deepEqual(readFileSync(join(f.payload, "bin", "grok")), bytes);
  }
});

test("changed placed bytes or mode refuses reuse without deleting it", t => {
  for (const mode of [false, true]) {
    const f = fixture(t);
    assert.equal(f.run().status, 0);
    const placed = join(f.payload, "bin", "grok");
    if (mode) chmodSync(placed, 0o644);
    else writeFileSync(placed, Buffer.alloc(bytes.length));
    const r = f.run();
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Placed files differ from verified original/);
    assert.equal(existsSync(placed), true);
  }
});

test("rename winner must itself verify", t => {
  const f = fixture(t);
  const r = f.run({ race: true });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Saved original differs from pin/);
  assert.equal(readFileSync(join(f.payload, "original"), "utf8"), "other writer");
});

test("rejects an unsupported engine and missing pin", t => {
  const f = fixture(t);
  assert.notEqual(f.run({}, ["install", "--root", f.root,
    "--engine", "muse"]).status, 0);
  writeFileSync(join(f.code, "acquire-pins.mjs"), "export const grokPins = {};\n" + f.fakePins);
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Unsupported grok platform/);
  assert.equal(existsSync(f.dest), false);
});

test("checksum metadata is required and downloaded bytes must match the pin", t => {
  for (const option of [{ checksum: "not-a-sha256" },
    { bytes: Buffer.alloc(bytes.length).toString("base64") }]) {
    const f = fixture(t);
    const r = f.run(option);
    assert.notEqual(r.status, 0);
    assert.equal(existsSync(f.dest), false);
  }
});

test("an empty competing destination is preserved", t => {
  const f = fixture(t);
  mkdirSync(f.dest, { recursive: true });
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Saved original differs from pin/);
  assert.equal(existsSync(f.dest), true);
});


test("rejects a failed HTTP response even when its body matches", t => {
  const f = fixture(t);
  const r = f.run({ checksumStatus: 404 });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Fetch failed: 404/);
  assert.equal(existsSync(f.dest), false);
});

test("rejects pinned size mismatch even when the hash matches", t => {
  const f = fixture(t);
  const pin = { version: "2.0.21", url: "https://vendor.invalid/grok",
    size: bytes.length + 1, sha256: hash(bytes) };
  writeFileSync(join(f.code, "acquire-pins.mjs"),
    `export const grokPins = { ${process.arch}: ${JSON.stringify(pin)} };\n` + f.fakePins);
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Downloaded original differs from pin/);
  assert.equal(existsSync(f.dest), false);
});


test("rejects a corrupted placement before publishing", t => {
  const f = fixture(t);
  const r = f.run({ corruptCopy: true });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Placed files differ from verified original/);
  assert.equal(existsSync(f.dest), false);
});


test("rejects an empty response body before reading metadata", t => {
  const f = fixture(t);
  const r = f.run({ noBody: true });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Fetch failed/);
  assert.equal(existsSync(f.dest), false);
});

test("rejects a saved original symlink even if its target matches", t => {
  const f = fixture(t);
  assert.equal(f.run().status, 0);
  const original = join(f.payload, "original");
  const target = "x".repeat(bytes.length);
  writeFileSync(join(f.payload, target), bytes);
  rmSync(original);
  symlinkSync(target, original);
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Saved original differs from pin/);
  assert.deepEqual(readFileSync(join(f.payload, "bin", "grok")), bytes);
});
