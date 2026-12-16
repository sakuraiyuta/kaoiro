import "../../scripts/test/fixtures/test-isolation.mjs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ENGINE_ARTIFACTS } from "@kaoiro/agent-common";
import { expect, it } from "vitest";

it.each([
  ["linux-x64", "x86_64-unknown-linux-musl"],
  ["linux-arm64", "aarch64-unknown-linux-musl"],
  ["darwin-arm64", "aarch64-apple-darwin"],
])("builds the %s identity from the pinned package", (target, triple) => {
  const root = mkdtempSync(join(tmpdir(), "kaoiro-codex-build-"));
  try {
    const pin = ENGINE_ARTIFACTS.find(
      (row) => row.name === `@openai/codex-${target}`,
    )!;
    const modules = join(root, "node_modules/.pnpm");
    const version = `${pin.version}-${target}`;
    const name = `@openai+codex@${version}`;
    const packageDir = join(modules, name, "node_modules/@openai/codex");
    const vendor = join(packageDir, "vendor", triple, "bin");
    const binary = join(vendor, "codex");
    mkdirSync(vendor, { recursive: true });
    const output = target === "linux-x64" ? root : join(root, "bundle");
    mkdirSync(join(output, "dist"), { recursive: true });
    writeFileSync(binary, target);
    const manifest = join(packageDir, "package.json");
    const script = fileURLToPath(
      new URL("../../scripts/write-codex-native.mjs", import.meta.url),
    );
    const args = [script, root, target];
    if (output !== root) args.push(output);
    const run = () => spawnSync(process.execPath, args, {
      encoding: "utf8",
    });
    writeFileSync(manifest, JSON.stringify({ version }));
    const good = run();
    expect(good.status, good.stderr).toBe(0);
    const identity = JSON.parse(
      readFileSync(join(output, "dist/codex-native.json"), "utf8"),
    );
    expect(identity.version).toBe(pin.version);
    expect(identity.sha256).toBe(
      createHash("sha256").update(target).digest("hex"),
    );
    const base = output === root ? root : packageDir;
    expect(join(base, identity.path)).toBe(binary);
    const extra = join(modules, `${name}-extra`);
    mkdirSync(extra);
    const ambiguous = run();
    expect(ambiguous.status).not.toBe(0);
    expect(ambiguous.stderr).toContain("missing or ambiguous");
    rmSync(extra, { recursive: true });
    writeFileSync(manifest, JSON.stringify({ version: "wrong" }));
    const bad = run();
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain("Codex version mismatch");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
