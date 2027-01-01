import "./fixtures/test-isolation.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = join(ROOT, "scripts", "collect-notices.mjs");
const NOTICES = join(ROOT, "scripts", "notices");
const PINS = JSON.parse(readFileSync(join(NOTICES, "pins.json"), "utf8"));
const KNOWN = JSON.parse(readFileSync(join(NOTICES, "known-names.json"), "utf8"));

const LICENCE = (name) => `Copyright (c) ${name}\n\nPermission is hereby granted to ${name}.\n`;
const NOTICE = (name) => `NOTICE for ${name}: keep this line.\n`;

function sandbox(callback) {
  const dir = mkdtempSync(join(tmpdir(), "kaoiro-notices-"));
  try {
    return callback(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Writes an installed package at <root>/node_modules/.pnpm/<key>/node_modules/<name>.
function install(root, { name, version, license = "MIT", files = {}, key }) {
  const dirKey = key ?? `${name.replace("/", "+")}@${version}`;
  const dir = join(root, "node_modules", ".pnpm", dirKey, "node_modules", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version, license }));
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), body);
  }
  return dir;
}

function sharpNatives(root, versions = {}) {
  for (const variant of ["linux-x64", "linuxmusl-x64"]) {
    install(root, { name: `@img/sharp-libvips-${variant}`, version: versions[variant] ?? "1.3.1", license: "LGPL-3.0-or-later" });
  }
}

function collect(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
}

function runner(workspace, stage, extra = []) {
  const out = join(workspace, "out", "THIRD-PARTY-NOTICES.txt");
  const result = collect(["runner", "--target", "linux-x64", "--workspace", workspace, "--stage", stage, "--out", out, ...extra]);
  return { result, out: () => readFileSync(out, "utf8") };
}

function knownFile(dir, names, libraries = KNOWN.libraries) {
  const path = join(dir, "known.json");
  writeFileSync(path, JSON.stringify({ runner: names, dashboard: [], server: [], libraries }));
  return path;
}

test("pinned texts match their recorded sha256", () => {
  for (const [id, entry] of Object.entries(PINS.texts)) {
    const body = readFileSync(join(NOTICES, entry.file));
    assert.equal(createHash("sha256").update(body).digest("hex"), entry.sha256, id);
  }
});

test("runner notices carry a licence file, its notice, and lowercase licence files", () => {
  sandbox((dir) => {
    const workspace = join(dir, "ws");
    const stage = join(dir, "stage");
    install(workspace, { name: "left-pad", version: "1.0.0", files: { "LICENSE": LICENCE("left-pad") } });
    install(workspace, { name: "telemetry", version: "1.4.2", files: { "LICENSE": LICENCE("telemetry"), "NOTICE": NOTICE("telemetry") } });
    install(workspace, { name: "khroma", version: "2.1.0", files: { "license": LICENCE("khroma") } });
    sharpNatives(stage);
    const known = knownFile(dir, ["left-pad", "telemetry", "khroma"]);
    const { result, out } = runner(workspace, stage, ["--known", known]);
    assert.equal(result.status, 0, result.stderr);
    const text = out();
    assert.match(text, /^Package: left-pad@1\.0\.0 \(npm\)/m);
    assert.ok(text.includes(LICENCE("left-pad").trim()));
    assert.ok(text.includes(LICENCE("khroma").trim()));
    assert.ok(text.includes(NOTICE("telemetry").trim()), "the NOTICE body must be copied");
    assert.ok(text.includes(LICENCE("telemetry").trim()));
  });
});

test("a known name without a LICENCE-type file fails, even when a NOTICE exists", () => {
  sandbox((dir) => {
    const workspace = join(dir, "ws");
    const stage = join(dir, "stage");
    install(workspace, { name: "left-pad", version: "1.0.0", files: { "NOTICE": NOTICE("left-pad") } });
    sharpNatives(stage);
    const { result } = runner(workspace, stage, ["--known", knownFile(dir, ["left-pad"])]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /left-pad@1\.0\.0 has no LICENCE-type file/);
  });
});

test("a known name fails for the installed copy that lacks its licence", () => {
  sandbox((dir) => {
    const workspace = join(dir, "ws");
    const stage = join(dir, "stage");
    install(workspace, { name: "d3-path", version: "1.0.9", files: { "LICENSE": LICENCE("d3-path") } });
    install(workspace, { name: "d3-path", version: "3.1.0" });
    sharpNatives(stage);
    const { result } = runner(workspace, stage, ["--known", knownFile(dir, ["d3-path"])]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /d3-path@3\.1\.0 has no LICENCE-type file/);
  });
});

test("a known name missing from the install fails with its name", () => {
  sandbox((dir) => {
    const workspace = join(dir, "ws");
    const stage = join(dir, "stage");
    install(workspace, { name: "left-pad", version: "1.0.0", files: { "LICENSE": LICENCE("left-pad") } });
    sharpNatives(stage);
    const { result } = runner(workspace, stage, ["--known", knownFile(dir, ["left-pad", "no-such-package"])]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /known package no-such-package is not installed/);
  });
});

test("an exact fallback fills a known name without any file in the install", () => {
  sandbox((dir) => {
    const workspace = join(dir, "ws");
    const stage = join(dir, "stage");
    install(workspace, { name: "tr46", version: "0.0.3" });
    sharpNatives(stage);
    const { result, out } = runner(workspace, stage, ["--known", knownFile(dir, ["tr46"])]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(out(), /^Package: tr46@0\.0\.3 \(fallback\)/m);
    assert.match(out(), /No text for this exact version is published/);
  });
});

test("an empty LICENCE-type file is no licence text, so a known name fails", () => {
  sandbox((dir) => {
    const workspace = join(dir, "ws");
    const stage = join(dir, "stage");
    install(workspace, { name: "left-pad", version: "1.0.0", files: { "LICENSE": "" } });
    sharpNatives(stage);
    const { result } = runner(workspace, stage, ["--known", knownFile(dir, ["left-pad"])]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /left-pad@1\.0\.0 has no LICENCE-type file/);
  });
});

test("an exact fallback is printed together with the NOTICE of the install", () => {
  sandbox((dir) => {
    const workspace = join(dir, "ws");
    const stage = join(dir, "stage");
    install(workspace, { name: "tr46", version: "0.0.3", files: { "NOTICE": NOTICE("tr46") } });
    sharpNatives(stage);
    const { result, out } = runner(workspace, stage, ["--known", knownFile(dir, ["tr46"])]);
    assert.equal(result.status, 0, result.stderr);
    const mit = readFileSync(join(NOTICES, PINS.texts["mit-tr46"].file), "utf8");
    assert.ok(out().includes(mit.trim()), "the fallback licence text must be printed");
    assert.ok(out().includes(NOTICE("tr46").trim()), "the NOTICE must be copied");
  });
});

test("a libvips library pinned out of known-names.json fails", () => {
  sandbox((dir) => {
    const workspace = join(dir, "ws");
    const stage = join(dir, "stage");
    mkdirSync(join(workspace, "node_modules", ".pnpm"), { recursive: true });
    sharpNatives(stage);
    const pins = structuredClone(PINS);
    const dropped = pins.libraries.splice(0, 1)[0].name;
    const pinsPath = join(dir, "pins.json");
    writeFileSync(pinsPath, JSON.stringify(pins));
    const { result } = runner(workspace, stage, ["--known", knownFile(dir, []), "--pins", pinsPath]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`libvips library ${dropped} is listed in known-names\\.json but not pinned`));
  });
});

test("a package without a licence and no fallback is listed on stderr only", () => {
  sandbox((dir) => {
    const workspace = join(dir, "ws");
    const stage = join(dir, "stage");
    install(workspace, { name: "build-only", version: "9.9.9" });
    install(workspace, { name: "left-pad", version: "1.0.0", files: { "LICENSE": LICENCE("left-pad") } });
    sharpNatives(stage);
    const { result, out } = runner(workspace, stage, ["--known", knownFile(dir, ["left-pad"])]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /build-only@9\.9\.9/);
    assert.doesNotMatch(out(), /build-only/);
  });
});

test("a licence file outside any JavaScript label is included (label-less control)", () => {
  sandbox((dir) => {
    const workspace = join(dir, "ws");
    const stage = join(dir, "stage");
    install(workspace, { name: "css-only", version: "2.0.0", files: { "LICENSE.md": LICENCE("css-only"), "dist/style.css": "a{}" } });
    sharpNatives(stage);
    const { result, out } = runner(workspace, stage, ["--known", knownFile(dir, ["css-only"])]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(out().includes(LICENCE("css-only").trim()));
  });
});

test("the selected sharp-libvips variant must be pinned, unselected variants are not checked", () => {
  sandbox((dir) => {
    const workspace = join(dir, "ws");
    const stage = join(dir, "stage");
    install(workspace, { name: "left-pad", version: "1.0.0", files: { "LICENSE": LICENCE("left-pad") } });
    sharpNatives(stage, { "linux-x64": "1.3.2" });
    const bad = runner(workspace, stage, ["--known", knownFile(dir, ["left-pad"])]);
    assert.notEqual(bad.result.status, 0);
    assert.match(bad.result.stderr, /@img\/sharp-libvips-linux-x64@1\.3\.2: expected sharp-libvips 1\.3\.1/);
    const fresh = join(dir, "stage-fresh");
    sharpNatives(fresh);
    install(fresh, { name: "@img/sharp-libvips-linux-arm64", version: "9.9.9" });
    const ok = runner(workspace, fresh, ["--known", knownFile(dir, ["left-pad"])]);
    assert.equal(ok.result.status, 0, ok.result.stderr);
  });
});

test("a selected variant missing from the deploy stage fails", () => {
  sandbox((dir) => {
    const workspace = join(dir, "ws");
    const stage = join(dir, "stage");
    install(workspace, { name: "left-pad", version: "1.0.0", files: { "LICENSE": LICENCE("left-pad") } });
    install(stage, { name: "@img/sharp-libvips-linux-x64", version: "1.3.1" });
    const { result } = runner(workspace, stage, ["--known", knownFile(dir, ["left-pad"])]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /@img\/sharp-libvips-linuxmusl-x64 is selected for linux-x64 but not in the deploy stage/);
  });
});

test("the runner notices include every pinned libvips library", () => {
  sandbox((dir) => {
    const workspace = join(dir, "ws");
    const stage = join(dir, "stage");
    mkdirSync(join(workspace, "node_modules", ".pnpm"), { recursive: true });
    sharpNatives(stage);
    const { result, out } = runner(workspace, stage, ["--known", knownFile(dir, [])]);
    assert.equal(result.status, 0, result.stderr);
    for (const library of PINS.libraries) {
      assert.ok(out().includes(`Package: ${library.name} ${library.version} (bundled`), library.name);
    }
  });
});

test("server notices check the builder toolchain against pins", () => {
  sandbox((dir) => {
    const deps = join(dir, "deps");
    const dashboard = join(dir, "dashboard");
    const device = join(dir, "device-ui");
    mkdirSync(join(deps, "file_system"), { recursive: true });
    writeFileSync(join(deps, "file_system", "hex_metadata.config"), '{<<"version">>,<<"1.1.1">>}.\n');
    mkdirSync(join(deps, "telemetry"), { recursive: true });
    writeFileSync(join(deps, "telemetry", "hex_metadata.config"), '{<<"version">>,<<"1.4.2">>}.\n{<<"licenses">>,[<<"Apache-2.0">>]}.\n');
    writeFileSync(join(deps, "telemetry", "LICENSE"), LICENCE("telemetry"));
    writeFileSync(join(deps, "telemetry", "NOTICE"), NOTICE("telemetry"));
    install(dashboard, { name: "uuid", version: "14.0.0", files: { "LICENSE": LICENCE("uuid") } });
    const svelte = {
      name: "svelte", version: "5.56.3", files: { LICENSE: LICENCE("svelte") },
    };
    install(dashboard, svelte);
    const svelteDir = install(device, svelte);
    install(device, {
      name: "esm-env", version: "1.2.2", files: { LICENSE: LICENCE("esm-env") },
    });
    const known = join(dir, "known.json");
    writeFileSync(known, JSON.stringify({
      runner: [], dashboard: ["uuid"], device: KNOWN.device,
      server: ["file_system", "telemetry"],
    }));
    const toolchain = join(dir, "toolchain.txt");
    writeFileSync(toolchain, "otp 29.0.2\nelixir 1.20.1\n");
    const out = join(dir, "server.txt");
    const clientNotices = join(dir, "client-notices.txt");
    writeFileSync(clientNotices, "client licence text\n");
    const args = (tc, deviceOptions = ["--device-ui", device]) => [
      "server", "--dashboard", dashboard, ...deviceOptions, "--hex", deps,
      "--toolchain", tc, "--client-notices", clientNotices,
      "--out", out, "--known", known,
    ];
    const ok = collect(args(toolchain));
    assert.equal(ok.status, 0, ok.stderr);
    const text = readFileSync(out, "utf8");
    assert.match(text, /^Package: file_system@1\.1\.1 \(fallback\)/m);
    assert.match(text, /^Package: telemetry@1\.4\.2 \(Hex\)/m);
    assert.ok(text.includes(NOTICE("telemetry").trim()));
    assert.equal(text.match(/^Package: svelte@5\.56\.3 \(npm\)/gm)?.length, 1);
    assert.match(text, /^Package: esm-env@1\.2\.2 \(npm\)/m);

    const omitted = collect(args(toolchain, []));
    assert.notEqual(omitted.status, 0);
    assert.match(omitted.stderr, /missing --device-ui/);

    rmSync(join(svelteDir, "LICENSE"));
    const missingText = collect(args(toolchain));
    assert.notEqual(missingText.status, 0);
    assert.match(missingText.stderr, /device-ui: svelte@5\.56\.3 has no LICENCE/);
    writeFileSync(join(svelteDir, "LICENSE"), LICENCE("svelte"));
    assert.match(text, /^Package: Erlang\/OTP 29\.0\.2 \(builder image\)/m);
    assert.match(text, /^Package: Elixir 1\.20\.1 \(builder image\)/m);
    assert.match(text, /^Package: kaoiro-client\.web \(bundled release\)/m);
    assert.ok(text.includes("client licence text"));
    writeFileSync(clientNotices, "");
    const empty = collect(args(toolchain));
    assert.notEqual(empty.status, 0);
    assert.match(empty.stderr, /kaoiro-client\.web notices are empty/);
    rmSync(clientNotices);
    const missing = collect(args(toolchain));
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /no kaoiro-client\.web notices/);
    const wrong = join(dir, "wrong.txt");
    writeFileSync(wrong, "otp 29.0.1\nelixir 1.20.1\n");
    const bad = collect(args(wrong));
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /builder OTP 29\.0\.1: expected 29\.0\.2/);
  });
});

test("the collector output is deterministic", () => {
  sandbox((dir) => {
    const workspace = join(dir, "ws");
    const stage = join(dir, "stage");
    install(workspace, { name: "b-pkg", version: "1.0.0", files: { "LICENSE": LICENCE("b") } });
    install(workspace, { name: "a-pkg", version: "1.0.0", files: { "LICENSE": LICENCE("a") } });
    sharpNatives(stage);
    const known = knownFile(dir, ["a-pkg", "b-pkg"]);
    const first = runner(workspace, stage, ["--known", known]);
    const second = runner(workspace, stage, ["--known", known]);
    assert.equal(first.out(), second.out());
  });
});
