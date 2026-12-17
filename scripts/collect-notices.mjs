#!/usr/bin/env node
// Collects the licence texts that the shipped runner archive and the server
// image must carry into one notices file (issue 1691).
//
//   node scripts/collect-notices.mjs runner --target <os-arch>
//     --workspace <repo root> --stage <pnpm deploy output> --out <file>
//   node scripts/collect-notices.mjs server --dashboard <dashboard dir>
//     --hex <deps dir> --toolchain <toolchain-versions.txt> --out <file>
//
// Inputs are every installed dependency, dev included, so the file may carry
// notices for packages that are not shipped. Native sharp-libvips packages are
// read from the deploy stage and only for the target's variants. Names in
// known-names.json must carry a LICENCE-type file in every installed copy, or
// an exact name@version fallback from pins.json. Other packages without a
// licence file are listed on stderr and do not stop the build.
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

function licenceFiles(dir) {
  return readdirSync(dir)
    .filter((name) => (LICENCE_RE.test(name) || NOTICE_RE.test(name)) && isFile(join(dir, name)))
    .sort();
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

// Each installed copy of a known name needs a LICENCE-type file or an exact fallback.
function checkKnown(names, packages, pins, label) {
  for (const name of names) {
    const copies = [...packages.values()].filter((p) => p.name === name);
    if (copies.length === 0) fail(`${label}: known package ${name} is not installed`);
    for (const copy of copies) {
      const id = `${copy.name}@${copy.version}`;
      if (copy.files.some((file) => LICENCE_RE.test(file))) continue;
      if (pins.fallback?.[id]) continue;
      fail(`${label}: ${id} has no LICENCE-type file and no exact fallback in pins.json`);
    }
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

function fileBlock(name, body) {
  return `${SUB}\nFile: ${name}\n${SUB}\n${withNewline(body)}`;
}

function packageSection(p) {
  const lines = [RULE, `Package: ${p.name}@${p.version} (${p.ecosystem})`, `Declared licence: ${p.declared}`];
  lines.push("Source: installed copy");
  for (const file of p.files) lines.push(fileBlock(file, readFileSync(join(p.dir, file), "utf8")).trimEnd());
  return `${lines.join("\n")}\n`;
}

function fallbackSection(id, entry, pins) {
  const [name, version] = [id.slice(0, id.lastIndexOf("@")), id.slice(id.lastIndexOf("@") + 1)];
  const lines = [RULE, `Package: ${name}@${version} (fallback)`, `Declared licence: ${entry.licence}`];
  lines.push(`Note: ${entry.note}`);
  for (const text of entry.texts) lines.push(fileBlock(text, textOf(pins, text)).trimEnd());
  return `${lines.join("\n")}\n`;
}

function libraryLines(library, pins) {
  const lines = [
    RULE,
    `Package: ${library.name} ${library.version} (bundled in the sharp-libvips ${pins.sharpLibvips.version} native library)`,
    `Declared licence (README table): ${library.readmeLicence}`,
    `Source: upstream file at version ${library.version} (${library.versionKey})`,
  ];
  for (const text of library.texts) lines.push(fileBlock(text, textOf(pins, text)).trimEnd());
  return `${lines.join("\n")}\n`;
}

function toolchainSection(label, version, entry, pins) {
  const lines = [RULE, `Package: ${label} ${version} (builder image)`, `Declared licence: Apache-2.0`];
  lines.push(`Source: pinned upstream file (${entry.source})`);
  for (const text of entry.texts) lines.push(fileBlock(basename(pins.texts[text].file), textOf(pins, text)).trimEnd());
  return `${lines.join("\n")}\n`;
}

const HEADER = [
  "THIRD-PARTY NOTICES",
  "",
  "This file reproduces the licence texts of third-party software that this",
  "release uses. It is generated by scripts/collect-notices.mjs from the",
  "installed dependencies, dev included, so it can also carry notices for",
  "packages that are not shipped. Packages without a licence file in the",
  "install are not listed here.",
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
  const silent = [...packages.values()].filter(
    (p) => p.files.length === 0 && !pins.fallback?.[`${p.name}@${p.version}`],
  );
  if (silent.length > 0) {
    const names = silent.map((p) => `${p.name}@${p.version}`).sort();
    process.stderr.write(`collect-notices: ${names.length} installed packages have no licence file (not known to ship): ${names.join(", ")}\n`);
  }
}

function sortedSections(packages, pins) {
  const sections = [];
  for (const id of [...packages.keys()].sort()) {
    const p = packages.get(id);
    if (p.files.length > 0) sections.push(packageSection(p));
    else if (pins.fallback?.[id]) sections.push(fallbackSection(id, pins.fallback[id], pins));
  }
  return sections;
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
  const sections = sortedSections(packages, pins);
  for (const library of pins.libraries) sections.push(libraryLines(library, pins));
  reportNoText(packages, pins);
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
  const hex = byId(scanHexDeps(need(options, "hex")));
  checkKnown(known.dashboard, dashboard, pins, "dashboard");
  checkKnown(known.server, hex, pins, "server");
  const sections = sortedSections(new Map([...dashboard, ...hex]), pins);
  sections.push(toolchainSection("Erlang/OTP", toolchain.otp, pins.toolchain.otp, pins));
  sections.push(toolchainSection("Elixir", toolchain.elixir, pins.toolchain.elixir, pins));
  reportNoText(new Map([...dashboard, ...hex]), pins);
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
