import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  chmod, copyFile, lstat, mkdir, mkdtemp, rename, rm,
} from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { grokPins, museManifestUrl, musePins } from "./acquire-pins.mjs";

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

async function verifyExisting(destination, pin, engine) {
  const payload = join(destination, "payload");
  if (!await fileMatches(join(payload, "original"), pin)) {
    throw new Error("Saved original differs from pin");
  }
  const placed = join(payload, "bin", engine);
  if (!await fileMatches(placed, pin)) {
    throw new Error("Placed files differ from verified original");
  }
  const info = await lstat(placed);
  if ((info.mode & 0o777) !== 0o755) {
    throw new Error("Placed files differ from verified original");
  }
}

async function fetchOk(url) {
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(`Fetch failed: ${response.status}`);
  }
  return response;
}

async function verifyVendor(engine, pin) {
  if (engine === "grok") {
    const checksum = (await (await fetchOk(`${pin.url}.sha256`)).text())
      .trim().split(/\s+/)[0];
    if (checksum !== pin.sha256) {
      throw new Error("Vendor checksum differs from pin");
    }
    return;
  }
  const manifest = await (await fetchOk(museManifestUrl)).json();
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
  let present = true;
  try {
    await lstat(destination);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    present = false;
  }
  if (present) {
    await verifyExisting(destination, pin, engine);
    return;
  }

  const stage = await mkdtemp(join(store, `.${engine}-staging-`));
  try {
    await verifyVendor(engine, pin);
    const response = await fetchOk(pin.url);
    const original = join(stage, "original");
    await pipeline(Readable.fromWeb(response.body), createWriteStream(original));
    if (!await fileMatches(original, pin)) {
      throw new Error("Downloaded original differs from pin");
    }
    await mkdir(join(stage, "bin"));
    await copyFile(original, join(stage, "bin", engine));
    await chmod(join(stage, "bin", engine), 0o755);
    if (!await fileMatches(join(stage, "bin", engine), pin)) {
      throw new Error("Placed files differ from verified original");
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
      args[3] !== "--engine" || !["grok", "muse"].includes(args[4]) || !args[2]) {
    throw new Error("usage: acquire install --root <directory> --engine <grok|muse>");
  }
  const glibc = process.report.getReport().header.glibcVersionRuntime;
  const engine = args[4];
  const pin = (engine === "grok" ? grokPins : musePins)[process.arch];
  if (process.platform !== "linux" || !glibc || !pin) {
    throw new Error(`Unsupported ${engine} platform`);
  }
  await install(args[2], pin, process.arch, engine);
}

main(process.argv.slice(2)).catch(error => {
  console.error(`acquire: ${error.message}`);
  process.exitCode = 1;
});
