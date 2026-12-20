import "./fixtures/test-isolation.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const source = fileURLToPath(
  new URL("../../standalone/runner/acquire.mjs", import.meta.url),
);
const hash = value => createHash("sha256").update(value).digest("hex");
const executable = '#!/bin/sh\nprintf called > "$TMPDIR/executed"\n';

function fixture(t, invalidArchive = false, binaryVariant = "normal",
  rootEntry = false) {
  const dir = mkdtempSync(join(tmpdir(), "momo-agy-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const code = join(dir, "code");
  const sourceTree = join(dir, "source");
  const root = join(dir, "root");
  mkdirSync(code);
  mkdirSync(sourceTree);
  copyFileSync(source, join(code, "acquire.mjs"));
  writeFileSync(join(sourceTree, "antigravity"), executable);
  chmodSync(join(sourceTree, "antigravity"), 0o775);
  mkdirSync(join(sourceTree, "assets"));
  chmodSync(join(sourceTree, "assets"), 0o775);
  writeFileSync(join(sourceTree, "assets", "resource"), "original resource");
  chmodSync(join(sourceTree, "assets", "resource"), 0o664);
  if (binaryVariant === "missing") rmSync(join(sourceTree, "antigravity"));
  if (binaryVariant === "noexec") chmodSync(join(sourceTree, "antigravity"), 0o644);
  if (binaryVariant === "symlink") {
    rmSync(join(sourceTree, "antigravity"));
    symlinkSync("assets/resource", join(sourceTree, "antigravity"));
  }
  symlinkSync("assets/resource", join(sourceTree, "link"));
  const file = join(dir, "archive.tar.gz");
  if (invalidArchive) writeFileSync(file, "not a compressed archive");
  else {
    // Without a "." entry, tar leaves the extraction root's mode alone.
    const entries = rootEntry ? ["."] : readdirSync(sourceTree);
    const tar = spawnSync("tar", ["-czf", file, "-C", sourceTree, ...entries]);
    assert.equal(tar.status, 0);
  }
  const archive = readFileSync(file);
  const pin = {version: "1.5.32", asset: "agy_cli_linux_x64.tar.gz",
    url: "https://vendor.invalid/archive.tar.gz", size: archive.length,
    sha256: hash(archive)};
  const releaseUrl = "https://vendor.invalid/release";
  const pinContent = `export const grokPins = {};\n` +
    `export const musePins = {}; export const museManifestUrl = \"https://vendor.invalid/manifest\";\n` +
    `export const antigravityReleaseUrl = ${JSON.stringify(releaseUrl)};\n` +
    `export const antigravityPins = {${process.arch}: ${JSON.stringify(pin)}};\n`;
  writeFileSync(join(code, "acquire-pins.mjs"), pinContent);
  const preload = join(code, "fake-vendor.mjs");
  writeFileSync(preload, `
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const fake = JSON.parse(process.env.FAKE_VENDOR);
globalThis.fetch = async url => {
  if (url.endsWith("/release")) {
    return new Response(fake.release + " ".repeat(fake.releasePad || 0),
      {status: fake.status || 200});
  }
  if (fake.race) {
    const path = join(fake.root, "engines", "antigravity-1.5.32-linux-${process.arch}");
    mkdirSync(join(path, "payload"), {recursive: true});
    writeFileSync(join(path, "payload", "original"), "other writer");
  }
  return new Response(Buffer.from(fake.bytes, "base64"));
};
`);
  const dest = join(root, "engines", `antigravity-1.5.32-linux-${process.arch}`);
  const payload = join(dest, "payload");
  const asset = {name: pin.asset, browser_download_url: pin.url,
    size: pin.size, digest: `sha256:${pin.sha256}`};
  const release = {tag_name: pin.version, assets: [asset]};
  function run(options = {}, args = ["install", "--root", root,
    "--engine", "antigravity"], umask = "022") {
    const fake = {root, release: JSON.stringify(release),
      bytes: archive.toString("base64"), ...options};
    const r = spawnSync("sh", ["-c", `umask ${umask} && exec "$0" "$@"`,
      process.execPath, "--import", preload,
      join(code, "acquire.mjs"), ...args], {
      encoding: "utf8", env: {...process.env, FAKE_VENDOR: JSON.stringify(fake),
        TMPDIR: dir},
    });
    assert.equal(existsSync(join(dir, "executed")), false);
    return r;
  }
  return {archive, code, dest, dir, payload, pin, release, root, run};
}

test("verified archive and offline tree revalidation", t => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(join(f.payload, "original")), f.archive);
  assert.equal(readFileSync(join(f.payload, "bin", "antigravity"), "utf8"),
    executable);
  assert.equal(f.run({status: 404}).status, 0);
});

test("forged release matching altered archive cannot replace fixed pin", t => {
  const f = fixture(t);
  const altered = Buffer.from("fake archive");
  const fakeRelease = {tag_name: f.pin.version, assets: [{name: f.pin.asset,
    browser_download_url: "https://vendor.invalid/other.tar.gz",
    size: altered.length, digest: `sha256:${hash(altered)}`}]};
  const r = f.run({release: JSON.stringify(fakeRelease),
    bytes: altered.toString("base64")});
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Vendor release differs from pin/);
  assert.equal(existsSync(f.dest), false);
});

test("release status, fields, missing and duplicate assets fail closed", t => {
  const f = fixture(t);
  const mk = () => JSON.parse(JSON.stringify(f.release));
  const invalid = [];
  let v = mk(); v.tag_name = "other"; invalid.push(v);
  v = mk(); v.assets[0].name = "other"; invalid.push(v);
  v = mk(); v.assets[0].browser_download_url += "-other"; invalid.push(v);
  v = mk(); v.assets[0].size++; invalid.push(v);
  v = mk(); v.assets[0].digest = "sha256:" + "0".repeat(64); invalid.push(v);
  v = mk(); v.assets.push(v.assets[0]); invalid.push(v);
  for (const release of invalid) {
    const r = f.run({release: JSON.stringify(release)});
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Vendor release differs from pin/);
    assert.equal(existsSync(f.dest), false);
  }
  assert.notEqual(f.run({status: 404}).status, 0);
  assert.notEqual(f.run({release: "not json"}).status, 0);
  assert.equal(existsSync(f.dest), false);
});

test("invalid archive is not placed even if it matches the fixture pin", t => {
  const f = fixture(t, true);
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Archive extraction failed/);
  assert.equal(existsSync(f.dest), false);
});

test("saved archive missing or altered refuses reuse and preserves placement", t => {
  for (const missing of [true, false]) {
    const f = fixture(t);
    assert.equal(f.run().status, 0);
    const original = join(f.payload, "original");
    if (missing) rmSync(original);
    else writeFileSync(original, Buffer.alloc(f.archive.length));
    const r = f.run();
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, missing ? /Saved original is missing/ :
      /Saved original differs from pin/);
    assert.equal(readFileSync(join(f.payload, "bin", "antigravity"), "utf8"),
      executable);
  }
});

test("umask 022 and 077 callers see the same extracted tree", t => {
  const args = f => ["install", "--root", f.root, "--engine", "antigravity"];
  for (const [first, second, rootEntry] of [["022", "077", false],
    ["077", "022", false], ["022", "077", true], ["077", "022", true]]) {
    const f = fixture(t, false, "normal", rootEntry);
    const initial = f.run({}, args(f), first);
    assert.equal(initial.status, 0, initial.stderr);
    const again = f.run({}, args(f), second);
    assert.equal(again.status, 0, again.stderr);
    chmodSync(join(f.payload, "bin", "assets", "resource"), 0o600);
    for (const umask of [first, second]) {
      const r = f.run({}, args(f), umask);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /Placed files differ from verified original/);
    }
  }
});

test("release JSON is capped at 2 MiB", t => {
  const f = fixture(t);
  const pad = 2 * 1024 * 1024 - JSON.stringify(f.release).length;
  assert.equal(f.run({releasePad: pad}).status, 0);
  const over = fixture(t);
  const r = over.run({releasePad: pad + 1});
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Metadata exceeds 2097152 bytes/);
  assert.equal(existsSync(over.dest), false);
});

test("tree content, names, type, link and mode mismatches refuse reuse", t => {
  const cases = [
    tree => writeFileSync(join(tree, "assets", "resource"), "changed resource!"),
    tree => writeFileSync(join(tree, "extra"), "extra"),
    tree => rmSync(join(tree, "assets", "resource")),
    tree => {
      rmSync(join(tree, "link"));
      writeFileSync(join(tree, "link"), "x");
      chmodSync(join(tree, "link"), 0o777);
    },
    tree => {rmSync(join(tree, "link")); symlinkSync("antigravity", join(tree, "link"));},
    tree => chmodSync(join(tree, "antigravity"), 0o644),
  ];
  for (const damage of cases) {
    const f = fixture(t);
    const initial = f.run();
    assert.equal(initial.status, 0, initial.stderr);
    const tree = join(f.payload, "bin");
    damage(tree);
    const r = f.run();
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Placed files differ from verified original/);
    assert.equal(existsSync(join(f.payload, "original")), true);
  }
});

test("a conflicting winner must verify and is not deleted", t => {
  const f = fixture(t);
  const r = f.run({race: true});
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Saved original differs from pin/);
  assert.equal(readFileSync(join(f.payload, "original"), "utf8"), "other writer");
});

test("archive and release pins cover x64 and arm64", async () => {
  const {antigravityPins, antigravityReleaseUrl} = await import(
    "../../standalone/runner/acquire-pins.mjs"
  );
  assert.equal(antigravityReleaseUrl,
    "https://api.github.com/repos/google-antigravity/antigravity-cli/" +
    "releases/tags/1.5.32");
  assert.deepEqual(Object.keys(antigravityPins).sort(), ["arm64", "x64"]);
  assert.deepEqual([antigravityPins.x64.size, antigravityPins.x64.sha256],
    [126349382, "e27ebe5049e0dd31d5d7340ac02375e15cacc892e879050343ad2446ffb35a5b"]);
  assert.deepEqual([antigravityPins.arm64.size, antigravityPins.arm64.sha256],
    [115834273, "81645d3773b58e47a172b714110cc86ac98ff3533d60bd6169b736234817fa32"]);
});

test("downloaded archive differing from its pin is not placed", t => {
  const f = fixture(t);
  const r = f.run({bytes: Buffer.alloc(f.archive.length).toString("base64")});
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Downloaded original differs from pin/);
  assert.equal(existsSync(f.dest), false);
});

test("a configured pin does not allow an unsupported engine name", t => {
  const f = fixture(t);
  const r = f.run({}, ["install", "--root", f.root, "--engine", "unknown"]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /usage: acquire/);
  assert.equal(existsSync(f.dest), false);
});


test("archive must contain a regular executable", t => {
  for (const variant of ["missing", "noexec", "symlink"]) {
    const f = fixture(t, false, variant);
    const r = f.run();
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Antigravity executable is missing/);
    assert.equal(existsSync(f.dest), false);
  }
});
