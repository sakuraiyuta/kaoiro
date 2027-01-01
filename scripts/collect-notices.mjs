#!/usr/bin/env node
// Collects the licence texts that the shipped runner archive and the server
// image must carry into one notices file (issue 1691).
//
//   node scripts/collect-notices.mjs runner --target <os-arch>
//     --workspace <repo root> --stage <pnpm deploy output> --out <file>
//   node scripts/collect-notices.mjs server --dashboard <dashboard dir>
//     --device-ui <device UI dir> --hex <deps dir>
//     --toolchain <toolchain-versions.txt> --client-notices <file> --out <file>
//
// Inputs are every installed dependency, dev included, so the file may carry
// notices for packages that are not shipped. Native sharp-libvips packages are
// read from the deploy stage and only for the target's variants. Names in
// known-names.json must carry a LICENCE-type file in every installed copy, or
// an exact name@version fallback from pins.json. Other packages without a
// licence file are listed on stderr and do not stop the build. The libvips
// library names in known-names.json must equal those in pins.json.
// Optional --pins and --known override the checked-in data (tests use this).

import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const NOTICES = join(HERE, "notices");
const LICENCE_RE = /^(LICEN[CS]E|COPYING|COPYRIGHT)([._-].*)?$/i;
const NOTICE_RE = /^NOTICE([._-].*)?$/i;
const RULE = "=".repeat(80);
const SUB = "-".repeat(80);

class CollectError extends Error {}

function fail(message) {
  throw new CollectError(message);
}

function isRealDirectory(path) {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function parseArgs(argv) {
  const [mode, ...rest] = argv;
  if (mode !== "runner" && mode !== "server") fail("usage: collect-notices.mjs runner|server ...");
  const options = { mode };
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i];
    if (!flag?.startsWith("--") || rest[i + 1] === undefined) fail(`bad argument: ${flag ?? "(missing)"}`);
    options[flag.slice(2)] = rest[i + 1];
  }
  return options;
}

function need(options, key) {
  if (!options[key]) fail(`missing --${key}`);
  return options[key];
}

function loadJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fail(`cannot read ${path}: ${error.message}`);
  }
}

function declaredLicence(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const names = value.map((item) => (typeof item === "string" ? item : item?.type ?? "?"));
    return names.join(" OR ") || "(none)";
  }
  if (value && typeof value === "object") return value.type ?? "(none)";
  return "(none)";
}

// Files with text only: an empty licence file is no licence text.
function licenceFiles(dir) {
  return readdirSync(dir)
    .filter((name) => (LICENCE_RE.test(name) || NOTICE_RE.test(name)) && isFile(join(dir, name)))
    .filter((name) => readFileSync(join(dir, name), "utf8").trim() !== "")
    .sort();
}

function idOf(p) {
  return `${p.name}@${p.version}`;
}

// Every installed package under <root>/node_modules/.pnpm, with its directory.
// Symbolic links are other store entries or workspace packages and are skipped,
// so each package is read where it is installed.
function scanStore(root) {
  const store = join(root, "node_modules", ".pnpm");
  if (!isRealDirectory(store)) fail(`no installed store at ${store}`);
  const found = [];
  for (const key of readdirSync(store).sort()) {
    const modules = join(store, key, "node_modules");
    if (!isRealDirectory(modules)) continue;
    for (const entry of readdirSync(modules).sort()) {
      if (entry === ".bin") continue;
      if (entry.startsWith("@")) {
        if (!isRealDirectory(join(modules, entry))) continue;
        for (const sub of readdirSync(join(modules, entry)).sort()) {
          addPackage(found, `${entry}/${sub}`, join(modules, entry, sub), "npm");
        }
      } else {
        addPackage(found, entry, join(modules, entry), "npm");
      }
    }
  }
  return found;
}

function addPackage(found, name, dir, ecosystem) {
  if (name.startsWith("@kaoiro/") || !isRealDirectory(dir)) return;
  const manifest = join(dir, "package.json");
  if (!isFile(manifest)) return;
  const json = loadJson(manifest);
  const version = String(json.version ?? "");
  if (!version) fail(`${name} has no version in ${dir}`);
  found.push({
    name,
    version,
    ecosystem,
    declared: declaredLicence(json.license ?? json.licenses),
    dir,
    files: licenceFiles(dir),
  });
}

// Hex dependencies: deps/<name>/ with the version in hex_metadata.config (or mix.exs).
function scanHexDeps(depsDir) {
  if (!isRealDirectory(depsDir)) fail(`no Hex deps directory at ${depsDir}`);
  const found = [];
  for (const name of readdirSync(depsDir).sort()) {
    const dir = join(depsDir, name);
    if (!isRealDirectory(dir)) continue;
    let version;
    let declared = "(none)";
    const metadata = join(dir, "hex_metadata.config");
    if (isFile(metadata)) {
      const text = readFileSync(metadata, "utf8");
      const v = /<<"version">>\s*,\s*<<"([^"]+)">>/.exec(text);
      if (v) version = v[1];
      const l = /<<"licenses">>\s*,\s*\[([^\]]*)\]/.exec(text);
      if (l) declared = [...l[1].matchAll(/<<"([^"]*)">>/g)].map((m) => m[1]).join(" OR ") || "(none)";
    }
    if (!version && isFile(join(dir, "mix.exs"))) {
      const m = /@version\s+"([^"]+)"/.exec(readFileSync(join(dir, "mix.exs"), "utf8"));
      if (m) version = m[1];
    }
    if (!version) fail(`${name} has no version in hex_metadata.config or mix.exs`);
    found.push({ name, version, ecosystem: "Hex", declared, dir, files: licenceFiles(dir) });
  }
  return found;
}

function byId(packages) {
  const map = new Map();
  for (const p of packages) {
    const id = `${p.name}@${p.version}`;
    if (!map.has(id)) map.set(id, p);
  }
  return map;
}

// The licence text of one installed copy: its LICENCE-type files, else its
// exact fallback from pins.json. The checks and the output both use this.
function licenceBody(p, pins) {
  const files = p.files.filter((file) => LICENCE_RE.test(file));
  if (files.length > 0) return { files };
  const fallback = pins.fallback?.[idOf(p)];
  return fallback ? { fallback } : null;
}

// Each installed copy of a known name needs a licence text (see licenceBody).
function checkKnown(names, packages, pins, label) {
  for (const name of names) {
    const copies = [...packages.values()].filter((p) => p.name === name);
    if (copies.length === 0) fail(`${label}: known package ${name} is not installed`);
    for (const copy of copies) {
      if (!licenceBody(copy, pins)) {
        fail(`${label}: ${idOf(copy)} has no LICENCE-type file with text and no exact fallback in pins.json`);
      }
    }
  }
}

// The libvips names are listed on their own in known-names.json, so a pin that
// goes missing, or is added without a listing, stops the build.
function checkLibraries(known, pins) {
  const listed = new Set(known.libraries ?? []);
  const pinned = new Set(pins.libraries.map((library) => library.name));
  for (const name of listed) {
    if (!pinned.has(name)) fail(`libvips library ${name} is listed in known-names.json but not pinned in pins.json`);
  }
  for (const name of pinned) {
    if (!listed.has(name)) fail(`libvips library ${name} is pinned in pins.json but not listed in known-names.json`);
  }
}

function textOf(pins, id) {
  const entry = pins.texts?.[id];
  if (!entry) fail(`pins.json has no text ${id}`);
  const path = join(NOTICES, entry.file);
  if (!isFile(path)) fail(`pinned text missing: ${path}`);
  return readFileSync(path, "utf8");
}

function withNewline(text) {
  return text.endsWith("\n") ? text : `${text}\n`;
}

// A file block, without its trailing newline, so sections join with "\n".
function fileBlock(name, body) {
  return `${SUB}\nFile: ${name}\n${SUB}\n${withNewline(body)}`.trimEnd();
}

// One section: the RULE line, its header lines, then its file blocks.
function section(header, blocks) {
  return `${[RULE, ...header, ...blocks].join("\n")}\n`;
}

// An installed copy: its licence text (or its fallback) and its NOTICE files.
function packageSection(p, pins) {
  const body = licenceBody(p, pins);
  const notices = p.files
    .filter((file) => NOTICE_RE.test(file))
    .map((file) => fileBlock(file, readFileSync(join(p.dir, file), "utf8")));
  if (body?.fallback) {
    const entry = body.fallback;
    const header = [
      `Package: ${p.name}@${p.version} (fallback)`,
      `Declared licence: ${entry.licence}`,
      `Note: ${entry.note}`,
    ];
    return section(header, [...entry.texts.map((text) => fileBlock(text, textOf(pins, text))), ...notices]);
  }
  const header = [
    `Package: ${p.name}@${p.version} (${p.ecosystem})`,
    `Declared licence: ${p.declared}`,
    "Source: installed copy",
  ];
  const licences = (body?.files ?? []).map((file) => fileBlock(file, readFileSync(join(p.dir, file), "utf8")));
  return section(header, [...licences, ...notices]);
}

function libraryLines(library, pins) {
  const header = [
    `Package: ${library.name} ${library.version} (bundled in the sharp-libvips ${pins.sharpLibvips.version} native library)`,
    `Declared licence (README table): ${library.readmeLicence}`,
    `Source: upstream file at version ${library.version} (${library.versionKey})`,
  ];
  return section(header, library.texts.map((text) => fileBlock(text, textOf(pins, text))));
}

function toolchainSection(label, version, entry, pins) {
  const header = [
    `Package: ${label} ${version} (builder image)`,
    "Declared licence: Apache-2.0",
    `Source: pinned upstream file (${entry.source})`,
  ];
  return section(header, entry.texts.map((text) => fileBlock(basename(pins.texts[text].file), textOf(pins, text))));
}

const HEADER = [
  "THIRD-PARTY NOTICES",
  "",
  "This file reproduces the licence texts of third-party software that this",
  "release uses. It is generated by scripts/collect-notices.mjs from the",
  "installed dependencies, dev included, so it can also carry notices for",
  "packages that are not shipped. Packages without a licence file in the",
  "install are not listed here. The server image also includes notices from",
  "the bundled client release.",
  "",
].join("\n");

function assemble(sections, out) {
  if (sections.length === 0) fail("no notices collected");
  const text = `${HEADER}\n${sections.join("\n")}`;
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, text);
  process.stderr.write(`collect-notices: wrote ${out} (${sections.length} sections, ${Buffer.byteLength(text)} bytes)\n`);
}

function reportNoText(packages, pins) {
  const silent = packages.filter((p) => !licenceBody(p, pins));
  if (silent.length > 0) {
    const names = [...new Set(silent.map(idOf))].sort();
    process.stderr.write(`collect-notices: ${names.length} installed packages have no licence file (not known to ship): ${names.join(", ")}\n`);
  }
}

// `packages` is a list with one entry per installed copy. Sorted by id.
function sortedSections(packages, pins) {
  return packages
    .filter((p) => p.files.length > 0 || pins.fallback?.[idOf(p)])
    .sort((a, b) => (idOf(a) < idOf(b) ? -1 : idOf(a) > idOf(b) ? 1 : 0))
    .map((p) => packageSection(p, pins));
}

async function runnerMode(options, pins, known) {
  const { nativeImagePackages } = await import("../runner/deploy/verify-release.mjs");
  const target = need(options, "target");
  const workspace = need(options, "workspace");
  const stage = need(options, "stage");
  const names = nativeImagePackages(target).map((name) => `@img/${name}`);
  const stagedNatives = scanStore(stage).filter((p) => names.includes(p.name));
  for (const name of names.filter((n) => n.startsWith("@img/sharp-libvips-"))) {
    const copies = stagedNatives.filter((p) => p.name === name);
    if (copies.length === 0) fail(`${name} is selected for ${target} but not in the deploy stage`);
    for (const copy of copies) {
      if (copy.version !== pins.sharpLibvips.version) {
        fail(`${name}@${copy.version}: expected sharp-libvips ${pins.sharpLibvips.version} (tag ${pins.sharpLibvips.tag})`);
      }
    }
  }
  const packages = byId(scanStore(workspace));
  for (const p of stagedNatives) if (!packages.has(`${p.name}@${p.version}`)) packages.set(`${p.name}@${p.version}`, p);
  checkKnown(known.runner, packages, pins, "runner");
  checkLibraries(known, pins);
  const list = [...packages.values()];
  const sections = sortedSections(list, pins);
  for (const library of pins.libraries) sections.push(libraryLines(library, pins));
  reportNoText(list, pins);
  assemble(sections, need(options, "out"));
}

async function serverMode(options, pins, known) {
  const toolchain = parseToolchain(need(options, "toolchain"));
  if (toolchain.otp !== pins.toolchain.otp.version) {
    fail(`builder OTP ${toolchain.otp}: expected ${pins.toolchain.otp.version} (pins.json)`);
  }
  if (toolchain.elixir !== pins.toolchain.elixir.version) {
    fail(`builder Elixir ${toolchain.elixir}: expected ${pins.toolchain.elixir.version} (pins.json)`);
  }
  const dashboard = byId(scanStore(need(options, "dashboard")));
  const device = scanStore(need(options, "device-ui"));
  const hex = byId(scanHexDeps(need(options, "hex")));
  checkKnown(known.dashboard, dashboard, pins, "dashboard");
  checkKnown(known.device, device, pins, "device-ui");
  checkKnown(known.server, hex, pins, "server");
  // Verify the stores independently before merging duplicate npm notices.
  const npm = byId([...device, ...dashboard.values()]);
  const list = [...npm.values(), ...hex.values()];
  const sections = sortedSections(list, pins);
  sections.push(toolchainSection("Erlang/OTP", toolchain.otp, pins.toolchain.otp, pins));
  sections.push(toolchainSection("Elixir", toolchain.elixir, pins.toolchain.elixir, pins));
  const clientNotices = need(options, "client-notices");
  if (!isFile(clientNotices)) fail(`no kaoiro-client.web notices at ${clientNotices}`);
  const clientText = readFileSync(clientNotices, "utf8");
  if (!clientText.trim()) fail("kaoiro-client.web notices are empty");
  sections.push(section(["Package: kaoiro-client.web (bundled release)"],
    [fileBlock("THIRD-PARTY-NOTICES.txt", clientText)]));
  reportNoText(list, pins);
  assemble(sections, need(options, "out"));
}

function parseToolchain(path) {
  if (!isFile(path)) fail(`no toolchain versions file at ${path}`);
  const values = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const [key, value] = line.trim().split(/\s+/);
    if (key && value) values[key] = value;
  }
  if (!values.otp || !values.elixir) fail(`${path} must list "otp <version>" and "elixir <version>"`);
  return values;
}

async function main(argv) {
  const options = parseArgs(argv);
  const pins = loadJson(options.pins ?? join(NOTICES, "pins.json"));
  const known = loadJson(options.known ?? join(NOTICES, "known-names.json"));
  if (options.mode === "runner") await runnerMode(options, pins, known);
  else await serverMode(options, pins, known);
}

main(process.argv.slice(2)).catch((error) => {
  if (error instanceof CollectError) {
    process.stderr.write(`collect-notices: ${error.message}\n`);
    process.exit(1);
  }
  throw error;
});
