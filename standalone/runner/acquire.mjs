import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import {
  chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readlink, rename, rm,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { antigravityPins, antigravityReleaseUrl, grokPins, museManifestUrl,
  musePins } from "./acquire-pins.mjs";

const metadataDeadline = 30 * 1000;
const binaryDeadline = 30 * 60 * 1000;
const checksumLimit = 4 * 1024;
const jsonLimit = 2 * 1024 * 1024;
const cacheHint = "Deselect this engine, or replace the engine cache as " +
  "described under Damaged engine cache in the standalone trial guide.";

class Damage extends Error {
  constructor(message, hint = cacheHint) {
    super(message);
    this.hint = hint;
  }
}

async function fileMatches(path, pin) {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  if (!info.isFile() || info.size !== pin.size) return false;
  const hash = createHash("sha256");
  for await (const data of createReadStream(path)) hash.update(data);
  return hash.digest("hex") === pin.sha256;
}

async function treeMatches(actual, expected) {
  const [left, right] = await Promise.all([lstat(actual), lstat(expected)]);
  if ((left.mode & 0o7777) !== (right.mode & 0o7777)) return false;
  if (right.isSymbolicLink()) {
    return left.isSymbolicLink() &&
      await readlink(actual) === await readlink(expected);
  }
  if (right.isFile()) {
    if (!left.isFile() || left.size !== right.size) return false;
    const hash = createHash("sha256");
    for await (const data of createReadStream(expected)) hash.update(data);
    return fileMatches(actual, { size: right.size, sha256: hash.digest("hex") });
  }
  if (!right.isDirectory() || !left.isDirectory()) return false;
  const [names, expectedNames] = await Promise.all([readdir(actual), readdir(expected)]);
  names.sort();
  expectedNames.sort();
  if (JSON.stringify(names) !== JSON.stringify(expectedNames)) return false;
  for (const name of names) {
    if (!await treeMatches(join(actual, name), join(expected, name))) return false;
  }
  return true;
}

// A fixed umask makes the extracted modes independent of the caller's umask.
function extract(archive, target) {
  const result = spawnSync("sh", ["-c",
    "umask 022 && exec tar --no-same-owner --no-same-permissions " +
      '-xzf "$1" -C "$2"',
    "sh", archive, target], { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Archive extraction failed");
}

async function verifyExtracted(original, placed, store) {
  const stage = await mkdtemp(join(store, ".antigravity-verify-"));
  try {
    const expected = join(stage, "bin");
    await mkdir(expected);
    await chmod(expected, 0o755);
    extract(original, expected);
    let matches;
    try { matches = await treeMatches(placed, expected); } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      matches = false;
    }
    if (!matches) {
      throw new Damage("Placed files differ from verified original");
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function present(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function verifyExisting(destination, pin, engine) {
  const info = await lstat(destination);
  if (info.isDirectory() && (await readdir(destination)).length === 0) {
    throw new Damage(`Engine directory is empty: ${destination}`,
      "An acquisition may have been interrupted. Stop setup and the runner, " +
      "check that this directory is empty and not a link, remove only this " +
      "directory and retry. Nothing was deleted.");
  }
  const payload = join(destination, "payload");
  if (!await present(join(payload, "original"))) {
    throw new Damage("Saved original is missing");
  }
  if (!await fileMatches(join(payload, "original"), pin)) {
    throw new Damage("Saved original differs from pin");
  }
  if (engine === "antigravity") {
    await verifyExtracted(join(payload, "original"), join(payload, "bin"),
      dirname(destination));
    return;
  }
  const placed = join(payload, "bin", engine);
  if (!await fileMatches(placed, pin) ||
      ((await lstat(placed)).mode & 0o777) !== 0o755) {
    throw new Damage("Placed files differ from verified original");
  }
}

// One deadline covers connecting, redirects and reading the whole body.
async function fetchBounded(url, deadline, limit, sink, what) {
  const signal = AbortSignal.timeout(deadline);
  try {
    const response = await fetch(url, { signal });
    if (!response.ok || !response.body) {
      throw new Error(`Fetch failed: ${response.status}`);
    }
    let total = 0;
    const counter = new Transform({
      transform(chunk, encoding, done) {
        total += chunk.length;
        if (total > limit) {
          done(new Error(`${what} exceeds ${limit} bytes`));
        } else done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body), counter, sink);
  } catch (error) {
    if (!signal.aborted) throw error;
    throw new Error(`${what} timed out after ${deadline / 1000} s. ` +
      "Fix the network and retry, or deselect this engine.");
  }
}

async function fetchText(url, limit) {
  const chunks = [];
  const sink = new Writable({
    write(chunk, encoding, done) { chunks.push(chunk); done(); },
  });
  await fetchBounded(url, metadataDeadline, limit, sink, "Metadata");
  return Buffer.concat(chunks).toString("utf8");
}

async function verifyVendor(engine, pin) {
  if (engine === "grok") {
    const checksum = (await fetchText(`${pin.url}.sha256`, checksumLimit))
      .trim().split(/\s+/)[0];
    if (checksum !== pin.sha256) {
      throw new Error("Vendor checksum differs from pin");
    }
    return;
  }
  if (engine === "antigravity") {
    const release = JSON.parse(
      await fetchText(antigravityReleaseUrl, jsonLimit));
    const assets = release?.assets?.filter(asset => asset.name === pin.asset);
    const asset = assets?.length === 1 ? assets[0] : undefined;
    if (release?.tag_name !== pin.version || asset?.browser_download_url !== pin.url ||
        asset?.size !== pin.size || asset?.digest !== `sha256:${pin.sha256}`) {
      throw new Error("Vendor release differs from pin");
    }
    return;
  }
  const manifest = JSON.parse(await fetchText(museManifestUrl, jsonLimit));
  const artifact = manifest?.artifacts?.[pin.platform];
  if (manifest?.version !== pin.version ||
      manifest?.checksum_algorithm !== "sha256" ||
      artifact?.url !== pin.url || artifact?.size !== pin.size ||
      artifact?.checksum !== pin.sha256) {
    throw new Error("Vendor manifest differs from pin");
  }
}

async function install(root, pin, arch, engine) {
  const store = join(root, "engines");
  const destination = join(store, `${engine}-${pin.version}-linux-${arch}`);
  await mkdir(store, { recursive: true });
  if (await present(destination)) {
    await verifyExisting(destination, pin, engine);
    return;
  }

  // Leftover staging from a killed run may still be in use; never remove it.
  const stage = await mkdtemp(join(store, `.${engine}-staging-`));
  try {
    await verifyVendor(engine, pin);
    const original = join(stage, "original");
    await fetchBounded(pin.url, binaryDeadline, pin.size,
      createWriteStream(original), `${engine} download`);
    if (!await fileMatches(original, pin)) {
      throw new Error("Downloaded original differs from pin");
    }
    await mkdir(join(stage, "bin"));
    if (engine === "antigravity") {
      await chmod(join(stage, "bin"), 0o755);
      extract(original, join(stage, "bin"));
      const binary = await present(join(stage, "bin", "antigravity"));
      if (!binary?.isFile() || !(binary.mode & 0o111)) {
        throw new Error("Antigravity executable is missing");
      }
    } else {
      await copyFile(original, join(stage, "bin", engine));
      await chmod(join(stage, "bin", engine), 0o755);
      if (!await fileMatches(join(stage, "bin", engine), pin)) {
        throw new Error("Placed files differ from verified original");
      }
    }
    try {
      await mkdir(destination);
      await rename(stage, join(destination, "payload"));
    } catch (error) {
      if (error.code !== "EEXIST" && error.code !== "ENOTEMPTY") throw error;
      await verifyExisting(destination, pin, engine);
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function main(args) {
  if (args.length !== 5 || args[0] !== "install" || args[1] !== "--root" ||
      args[3] !== "--engine" || !["grok", "muse", "antigravity"].includes(args[4]) || !args[2]) {
    throw new Error("usage: acquire install --root <directory> --engine <grok|muse|antigravity>");
  }
  const glibc = process.report.getReport().header.glibcVersionRuntime;
  const engine = args[4];
  const pins = { grok: grokPins, muse: musePins, antigravity: antigravityPins };
  const pin = pins[engine][process.arch];
  if (process.platform !== "linux" || !glibc || !pin) {
    throw new Error(`Unsupported ${engine} platform`);
  }
  await install(args[2], pin, process.arch, engine);
}

// Fail unless main settles, even if nothing keeps the event loop alive.
process.exitCode = 1;
main(process.argv.slice(2)).then(() => { process.exitCode = 0; }, error => {
  console.error(`acquire: ${error.message}`);
  if (error.hint) console.error(`acquire: ${error.hint}`);
});
