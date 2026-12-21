import "./fixtures/test-isolation.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, symlinkSync, writeFileSync,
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
  for (const name of ["engines.mjs", "i18n.mjs", "messages"]) {
    cpSync(new URL(name, new URL("../../standalone/runner/", import.meta.url)),
      join(code, name), {recursive: true});
  }
  const pin = { version: "2.0.21", url: "https://vendor.invalid/grok",
    size: bytes.length, sha256: hash(bytes) };
  const musePin = { version: "1.5.0-R11039.1", platform: "test_linux",
    url: "https://vendor.invalid/muse", size: bytes.length, sha256: hash(bytes) };
  const fakePins = `export const museManifestUrl = "https://vendor.invalid/manifest.json";
export const musePins = { ${process.arch}: ${JSON.stringify(musePin)} };\n` +
    "export const antigravityPins = {};\n" +
    "export const antigravityReleaseUrl = \"https://vendor.invalid/release\";\n";
  writeFileSync(join(code, "acquire-pins.mjs"),
    `export const grokPins = { ${process.arch}: ${JSON.stringify(pin)} };\n` + fakePins);
  const preload = join(code, "fake-vendor.mjs");
  writeFileSync(preload, `
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
const fake = JSON.parse(process.env.FAKE_VENDOR);
const timeout = AbortSignal.timeout;
AbortSignal.timeout = ms => {
  appendFileSync(join(process.env.TMPDIR, "deadlines"), ms + "\\n");
  return timeout(fake.deadlines?.[ms] ?? ms);
};
// The deadline timer is unref'd; a real socket would keep the process alive.
const stall = signal => new Promise((resolve, reject) => {
  const alive = setInterval(() => {}, 1000);
  signal.addEventListener("abort", () => {
    clearInterval(alive);
    reject(signal.reason);
  });
});
const body = (signal, chunk, endless) => new Response(new ReadableStream({
  start(controller) {
    signal.addEventListener("abort", () => controller.error(signal.reason));
    if (chunk) controller.enqueue(chunk);
  },
  pull(controller) {
    if (endless) controller.enqueue(new Uint8Array(65536));
    else return stall(signal).catch(() => {});
  },
}));
if (fake.corruptCopy || fake.killOnRename) registerHooks({resolve(specifier, context, next) {
  if (specifier === "node:fs/promises" && !context.parentURL.endsWith("fake-fs.mjs")) {
    return {url: new URL("./fake-fs.mjs", import.meta.url).href, shortCircuit: true};
  }
  return next(specifier, context);
}});
globalThis.fetch = async (url, {signal}) => {
  const binary = !url.endsWith(".sha256") && !url.endsWith("manifest.json");
  if (fake.stallHeaders) return stall(signal);
  if (fake.neverSettle) return new Promise(() => {});
  if (fake.stallBody && binary) return body(signal);
  if (fake.endless && binary) return body(signal, undefined, true);
  if (fake.failure) return new Response("missing", {status: 404});
  if (fake.noBody && url.endsWith(".sha256")) {
    return {ok: true, body: null, text: async () => fake.checksum};
  }
  if (url.endsWith("manifest.json")) return new Response(fake.manifest +
    " ".repeat(fake.manifestPad || 0),
    {status: fake.manifestStatus || 200});
  if (url.endsWith(".sha256")) return new Response(fake.checksum + "  grok\\n",
    {status: fake.checksumStatus || 200});
  if (fake.race) {
    const name = fake.raceMuse ? "muse-1.5.0-R11039.1" : "grok-2.0.21";
    const destination = join(fake.root, "engines", name + "-linux-${process.arch}");
    mkdirSync(join(destination, "payload"), {recursive: true});
    writeFileSync(join(destination, "payload", "original"), "other writer");
  }
  return new Response(Buffer.from(fake.bytes, "base64"));
};
`);
  writeFileSync(join(code, "fake-fs.mjs"), `
export { chmod, lstat, mkdir, mkdtemp, readdir, readlink, rm } from "node:fs/promises";
import { copyFile as copy, rename as move, writeFile } from "node:fs/promises";
const fake = JSON.parse(process.env.FAKE_VENDOR);
export async function copyFile(from, to) {
  await copy(from, to);
  if (fake.corruptCopy) await writeFile(to, Buffer.alloc(${bytes.length}));
}
export async function rename(from, to) {
  if (fake.killOnRename) process.kill(process.pid, "SIGKILL");
  return move(from, to);
}
`);
  const dest = join(root, "engines", `grok-2.0.21-linux-${process.arch}`);
  const payload = join(dest, "payload");
  function run(options = {}, args = ["install", "--root", root, "--engine", "grok"]) {
    const fake = { root, checksum: hash(bytes), bytes: bytes.toString("base64"),
      manifest: JSON.stringify({ version: musePin.version, checksum_algorithm: "sha256",
        artifacts: { [musePin.platform]: {url: musePin.url, size: musePin.size,
          checksum: musePin.sha256} } }), ...options };
    const result = spawnSync(process.execPath, ["--import", preload,
      join(code, "acquire.mjs"), ...args], {
      encoding: "utf8", env: { ...process.env, FAKE_VENDOR: JSON.stringify(fake),
        TMPDIR: dir }, timeout: 20000,
    });
    assert.equal(existsSync(join(dir, "executed")), false);
    return result;
  }
  const museDest = join(root, "engines", `muse-${musePin.version}-linux-${process.arch}`);
  const runMuse = options => run(options, ["install", "--root", root, "--engine", "muse"]);
  const deadlines = () => readFileSync(join(dir, "deadlines"), "utf8")
    .trim().split("\n").map(Number);
  return { root, code, dest, payload, run, museDest, runMuse, musePin, fakePins,
    deadlines };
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
    assert.match(r.stderr, missing ? /Saved original is missing/ :
      /Saved original differs from pin/);
    assert.doesNotMatch(r.stderr, missing ? /differs/ : /missing/);
    assert.match(r.stderr, /Deselect this engine, or replace the engine cache/);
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
    "--engine", "unknown"]).status, 0);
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

test("an empty destination is reported as damage and preserved", t => {
  const f = fixture(t);
  mkdirSync(f.dest, { recursive: true });
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Engine directory is empty: .*grok-2\.0\.21-linux-/);
  assert.match(r.stderr, /remove only this directory and retry/);
  assert.equal(existsSync(f.dest), true);
  rmSync(f.dest, { recursive: true });
  assert.equal(f.run().status, 0);
});

test("an interrupted publication leaves recoverable damage only", t => {
  const f = fixture(t);
  const killed = f.run({ killOnRename: true });
  assert.equal(killed.signal, "SIGKILL");
  assert.deepEqual(readdirSync(f.dest), []);
  const store = join(f.root, "engines");
  const leftover = readdirSync(store).filter(name => name.startsWith("."));
  assert.equal(leftover.length, 1);
  assert.match(leftover[0], /^\.grok-staging-/);
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Engine directory is empty/);
  rmSync(f.dest, { recursive: true });
  assert.equal(f.run().status, 0);
  assert.deepEqual(readFileSync(join(f.payload, "bin", "grok")), bytes);
  assert.deepEqual(readdirSync(store).filter(name => name.startsWith(".")),
    leftover);
});

test("metadata over its cap is rejected and an exact-size body is accepted", t => {
  // The fake vendor appends "  grok\n" (7 bytes) to the checksum.
  const padded = hash(bytes) + " ".repeat(4096 - 7 - 64);
  const ok = fixture(t);
  assert.equal(ok.run({ checksum: padded }).status, 0);
  const f = fixture(t);
  const r = f.run({ checksum: padded + " " });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Metadata exceeds 4096 bytes/);
  assert.equal(existsSync(f.dest), false);
});

test("Muse manifest is capped at 2 MiB", t => {
  const limit = 2 * 1024 * 1024;
  const f = fixture(t);
  const manifest = JSON.stringify({ version: f.musePin.version,
    checksum_algorithm: "sha256", artifacts: { [f.musePin.platform]: {
      url: f.musePin.url, size: f.musePin.size, checksum: f.musePin.sha256 } } });
  const pad = limit - manifest.length;
  assert.equal(f.runMuse({ manifest, manifestPad: pad }).status, 0);
  const over = fixture(t);
  const r = over.runMuse({ manifest, manifestPad: pad + 1 });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Metadata exceeds 2097152 bytes/);
  assert.equal(existsSync(over.museDest), false);
});

test("a binary body beyond the pinned size stops before the full write", t => {
  const f = fixture(t);
  assert.equal(f.runMuse({}).status, 0);
  const r = f.run({ endless: true });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, new RegExp(`grok download exceeds ${bytes.length} bytes`));
  assert.equal(existsSync(f.dest), false);
  const store = join(f.root, "engines");
  assert.deepEqual(readdirSync(store), [`muse-1.5.0-R11039.1-linux-${process.arch}`]);
  assert.equal(f.runMuse({ failure: true }).status, 0);
});

test("an exit without a settled result is a failure", t => {
  const f = fixture(t);
  const r = f.run({ neverSettle: true });
  assert.equal(r.status, 1);
  assert.equal(existsSync(f.dest), false);
});

test("stalled metadata and binary requests hit their deadlines", t => {
  const deadlines = { 30000: 200, 1800000: 400 };
  const headers = fixture(t);
  let r = headers.run({ stallHeaders: true, deadlines });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Metadata timed out after 30 s/);
  assert.equal(existsSync(headers.dest), false);

  const body = fixture(t);
  r = body.run({ stallBody: true, deadlines });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /grok download timed out after 1800 s/);
  assert.deepEqual(body.deadlines(), [30000, 1800000]);
  assert.equal(existsSync(body.dest), false);
  assert.deepEqual(readdirSync(join(body.root, "engines")), []);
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


test("Muse acquisition and offline revalidation", t => {
  const f = fixture(t);
  assert.equal(f.runMuse({}).status, 0);
  assert.deepEqual(readFileSync(join(f.museDest, "payload", "original")), bytes);
  assert.deepEqual(readFileSync(join(f.museDest, "payload", "bin", "muse")), bytes);
  assert.equal(f.runMuse({ failure: true }).status, 0);
});

test("Muse rejects a manifest changed to match altered bytes", t => {
  const f = fixture(t);
  const altered = Buffer.from("altered vendor executable");
  const artifact = { url: "https://vendor.invalid/altered", size: altered.length,
    checksum: hash(altered) };
  const manifest = JSON.stringify({version: f.musePin.version,
    checksum_algorithm: "sha256", artifacts: {[f.musePin.platform]: artifact}});
  const r = f.runMuse({manifest, bytes: altered.toString("base64")});
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Vendor manifest differs from pin/);
  assert.equal(existsSync(f.museDest), false);
});

test("Muse rejects every mismatched or missing manifest field", t => {
  const f = fixture(t);
  const make = () => ({version: f.musePin.version, checksum_algorithm: "sha256",
    artifacts: {[f.musePin.platform]: {url: f.musePin.url, size: f.musePin.size,
      checksum: f.musePin.sha256}}});
  const invalid = [];
  let m = make(); m.version = "other"; invalid.push(m);
  m = make(); m.checksum_algorithm = "sha512"; invalid.push(m);
  m = make(); m.artifacts.other = m.artifacts[f.musePin.platform];
  delete m.artifacts[f.musePin.platform]; invalid.push(m);
  m = make(); m.artifacts[f.musePin.platform].url += "-other"; invalid.push(m);
  m = make(); m.artifacts[f.musePin.platform].size++; invalid.push(m);
  m = make(); m.artifacts[f.musePin.platform].checksum = "0".repeat(64); invalid.push(m);
  for (const manifest of invalid) {
    const r = f.runMuse({manifest: JSON.stringify(manifest)});
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Vendor manifest differs from pin/);
    assert.equal(existsSync(f.museDest), false);
  }
  assert.notEqual(f.runMuse({manifest: "not json"}).status, 0);
  assert.equal(existsSync(f.museDest), false);
});

test("Muse existing placement mismatch refuses reuse", t => {
  const f = fixture(t);
  assert.equal(f.runMuse({}).status, 0);
  const payload = join(f.museDest, "payload");
  writeFileSync(join(payload, "bin", "muse"), Buffer.alloc(bytes.length));
  const r = f.runMuse({});
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Placed files differ from verified original/);
  assert.equal(existsSync(join(payload, "bin", "muse")), true);
});


test("Muse missing original and concurrent winner cannot be reused", t => {
  const missing = fixture(t);
  assert.equal(missing.runMuse({}).status, 0);
  rmSync(join(missing.museDest, "payload", "original"));
  const r = missing.runMuse({});
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Saved original is missing/);
  assert.deepEqual(readFileSync(join(missing.museDest, "payload", "bin", "muse")), bytes);

  const race = fixture(t);
  const result = race.runMuse({race: true, raceMuse: true});
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Saved original differs from pin/);
  assert.equal(readFileSync(join(race.museDest, "payload", "original"), "utf8"),
    "other writer");
});

test("Muse release pins cover both Linux architectures", async () => {
  const { museManifestUrl, musePins } = await import(
    "../../standalone/runner/acquire-pins.mjs"
  );
  assert.equal(museManifestUrl,
    "https://lookaside.facebook.com/lookaside/muse/download/" +
    "?channel=muse&version=1.5.0-R11039.1&file=manifest.json");
  assert.deepEqual(Object.keys(musePins).sort(), ["arm64", "x64"]);
  assert.deepEqual([musePins.x64.platform, musePins.x64.size, musePins.x64.sha256],
    ["x86_linux", 498849176,
      "7dba01d1065a465f30db9a2042cc257cfd754975f34313e26f4ae8ab5240428d"]);
  assert.deepEqual([musePins.arm64.platform, musePins.arm64.size,
    musePins.arm64.sha256], ["aarch64_linux", 447008936,
    "f93d50f77f28344fe3ca10d15cd31114088e41d269e5b03a89d5362af1698666"]);
});

test("Muse rejects missing metadata or bytes that differ from the pin", t => {
  for (const option of [{failure: true},
    {bytes: Buffer.alloc(bytes.length).toString("base64")}]) {
    const f = fixture(t);
    const r = f.runMuse(option);
    assert.notEqual(r.status, 0);
    assert.equal(existsSync(f.museDest), false);
  }
});


test("Muse rejects a failed manifest response with a valid body", t => {
  const f = fixture(t);
  const r = f.runMuse({manifestStatus: 404});
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Fetch failed: 404/);
  assert.equal(existsSync(f.museDest), false);
});
