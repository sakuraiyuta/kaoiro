import "../../../scripts/test/fixtures/test-isolation.mjs";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CUSTOMIZATION_OWNER_NAMESPACE, sweepStaleCustomizationDirs } from "../src/customization.js";

describe("sweepStaleCustomizationDirs", () => {
  it("preserves invalid owner PIDs without probing them", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-sweep-invalid-"));
    const values = [0, -1, Number.MAX_SAFE_INTEGER + 1, null, "NaN", 1.5, 41, 42];
    const probed: number[] = [];
    try {
      for (const [index, pid] of values.entries()) {
        const path = join(root, `kaoiro-agy-${index}`);
        mkdirSync(path);
        writeFileSync(join(path, ".kaoiro-owner.json"), JSON.stringify({ namespace: CUSTOMIZATION_OWNER_NAMESPACE, uid: 1000, pid }));
      }
      sweepStaleCustomizationDirs({
        baseDir: root, uid: 1000,
        isProcessAlive: (pid) => { probed.push(pid); return pid === 41; },
      });
      expect(probed.sort()).toEqual([41, 42]);
      for (let index = 0; index < values.length - 1; index++) {
        expect(existsSync(join(root, `kaoiro-agy-${index}`))).toBe(true);
      }
      expect(existsSync(join(root, "kaoiro-agy-7"))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("同uid・namespaceの死んだ所有者だけを削除する", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-sweep-test-"));
    const owned = join(root, "kaoiro-agy-owned");
    const foreign = join(root, "kaoiro-agy-foreign");
    try {
      for (const path of [owned, foreign]) mkdirSync(join(path, ".agents"), { recursive: true });
      writeFileSync(join(owned, ".kaoiro-owner.json"), JSON.stringify({ namespace: CUSTOMIZATION_OWNER_NAMESPACE, uid: 1000, pid: 42 }));
      writeFileSync(join(foreign, ".kaoiro-owner.json"), JSON.stringify({ namespace: "other", uid: 1000, pid: 42 }));
      sweepStaleCustomizationDirs({ baseDir: root, uid: 1000, isProcessAlive: () => false });
      expect(existsSync(owned)).toBe(false);
      expect(existsSync(foreign)).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("読めないsweep rootでconstructor相当の掃除を失敗にしない", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-sweep-eacces-"));
    try {
      chmodSync(root, 0o000);
      expect(() => sweepStaleCustomizationDirs({ baseDir: root, uid: 1000 })).not.toThrow();
    } finally {
      chmodSync(root, 0o700);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("CustomizationDir", () => {
  const nodeArgs = ["--require", "/tmp/my 'dir'/preload.cjs"];
  const entryPath = "/opt/kaoiro 'v2' app/dist/kaoiro.js";
  const scratch = (): string => mkdtempSync(join(tmpdir(), "agy-tree-test-"));

  it("writes exactly the managed Stop hook, quoting the command, and an owner file without guard delegation", async () => {
    const { CustomizationDir, STOP_HOOK_TIMEOUT_SECONDS } = await import("../src/customization.js");
    const { antigravitySubcommandPrefix, shellSingleQuote } = await import("../src/subcommand.js");
    expect(shellSingleQuote("/plain/kaoiro.js")).toBe("'/plain/kaoiro.js'");
    expect(shellSingleQuote("/path with space/it's/kaoiro.js")).toBe("'/path with space/it'\\''s/kaoiro.js'");
    const dir = CustomizationDir.create({ nodePath: "/usr/bin/node", nodeArgs, entryPath });
    try {
      const hookCmd = antigravitySubcommandPrefix({ nodePath: "/usr/bin/node", nodeArgs, entryPath, subcommand: "hook" });
      expect(hookCmd).toBe("/usr/bin/node '--require' '/tmp/my '\\''dir'\\''/preload.cjs' '/opt/kaoiro '\\''v2'\\'' app/dist/kaoiro.js' wrapper antigravity hook");
      expect(dir.command).toBe(hookCmd);
      expect(dir.hooksPath).toBe(join(dir.path, ".agents", "hooks.json"));
      expect(JSON.parse(readFileSync(dir.hooksPath, "utf8"))).toEqual({
        hooks: { Stop: [{ type: "command", command: hookCmd, timeout: STOP_HOOK_TIMEOUT_SECONDS }] },
      });
      expect(STOP_HOOK_TIMEOUT_SECONDS).toBe(30);
      expect(readdirSync(join(dir.path, ".agents"))).toEqual(["hooks.json"]);
      expect(lstatSync(dir.path).mode & 0o777).toBe(0o700);
      const owner = JSON.parse(readFileSync(join(dir.path, ".kaoiro-owner.json"), "utf8")) as Record<string, unknown>;
      expect(owner).toEqual({ namespace: CUSTOMIZATION_OWNER_NAMESPACE, uid: process.getuid?.(), pid: process.pid });
    } finally {
      dir.close();
    }
  });

  it("each create makes a new root", async () => {
    const { CustomizationDir } = await import("../src/customization.js");
    const first = CustomizationDir.create({ nodePath: "/usr/bin/node", entryPath: "/k.js" });
    const second = CustomizationDir.create({ nodePath: "/usr/bin/node", entryPath: "/k.js" });
    try {
      expect(second.path).not.toBe(first.path);
    } finally {
      first.close();
      second.close();
    }
  });

  it("a create whose base is not a directory fails and leaves the base as it was", async () => {
    const { CustomizationDir } = await import("../src/customization.js");
    const base = scratch();
    // Not a directory, so this fails for root as well.
    const file = join(base, "not-a-dir");
    writeFileSync(file, "x");
    try {
      expect(() => CustomizationDir.create({ nodePath: "/usr/bin/node", entryPath: "/k.js" }, file)).toThrow();
      expect(readdirSync(base)).toEqual(["not-a-dir"]);
      expect(readFileSync(file, "utf8")).toBe("x");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("verify() reports a changed or removed hooks.json", async () => {
    const { CustomizationDir } = await import("../src/customization.js");
    const dir = CustomizationDir.create({ nodePath: "/usr/bin/node", entryPath: "/k.js" });
    try {
      expect(dir.verify()).toBe(true);
      writeFileSync(dir.hooksPath, "{}\n");
      expect(dir.verify()).toBe(false);
      rmSync(dir.hooksPath);
      expect(dir.verify()).toBe(false);
    } finally {
      dir.close();
    }
  });

  it("verify() follows no link: an identical hooks.json behind a symlinked .agents or file does not pass", async () => {
    const { CustomizationDir } = await import("../src/customization.js");
    const outside = scratch();
    for (const swap of ["agents", "file"] as const) {
      const dir = CustomizationDir.create({ nodePath: "/usr/bin/node", entryPath: "/k.js" });
      try {
        const original = readFileSync(dir.hooksPath);
        const copy = join(outside, `${swap}-copy`);
        mkdirSync(copy);
        writeFileSync(join(copy, "hooks.json"), original);
        if (swap === "agents") {
          rmSync(join(dir.path, ".agents"), { recursive: true });
          symlinkSync(copy, join(dir.path, ".agents"));
        } else {
          rmSync(dir.hooksPath);
          symlinkSync(join(copy, "hooks.json"), dir.hooksPath);
        }
        expect(readFileSync(dir.hooksPath)).toEqual(original);
        expect(dir.verify()).toBe(false);
      } finally {
        dir.close();
      }
    }
    // Closing removed the links, not what they pointed to.
    expect(readFileSync(join(outside, "agents-copy", "hooks.json"), "utf8")).toContain("Stop");
    expect(readFileSync(join(outside, "file-copy", "hooks.json"), "utf8")).toContain("Stop");
    rmSync(outside, { recursive: true, force: true });
  });

  it("close() removes its own root and leaves an outside sentinel byte for byte", async () => {
    const { CustomizationDir } = await import("../src/customization.js");
    const outside = scratch();
    const sentinel = join(outside, "sentinel.txt");
    writeFileSync(sentinel, "keep me\n");
    const dir = CustomizationDir.create({ nodePath: "/usr/bin/node", entryPath: "/k.js" });
    symlinkSync(outside, join(dir.path, "link-out"));
    symlinkSync(outside, join(dir.path, ".agents", "nested-link"));
    try {
      expect(dir.close()).toEqual({ removed: true });
      expect(existsSync(dir.path)).toBe(false);
      expect(readFileSync(sentinel, "utf8")).toBe("keep me\n");
      expect(readdirSync(outside)).toEqual(["sentinel.txt"]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("a root swapped for another directory of the same uid, or for a symlink, is neither verified nor removed", async () => {
    const { CustomizationDir } = await import("../src/customization.js");
    const outside = scratch();
    const sentinel = join(outside, "sentinel.txt");
    writeFileSync(sentinel, "keep me\n");
    for (const swap of ["directory", "symlink"] as const) {
      const dir = CustomizationDir.create({ nodePath: "/usr/bin/node", entryPath: "/k.js" });
      const moved = `${dir.path}-moved`;
      renameSync(dir.path, moved);
      try {
        if (swap === "directory") {
          // Same path, same uid, same content: only the identity differs.
          cpSync(moved, dir.path, { recursive: true });
        } else {
          symlinkSync(outside, dir.path);
        }
        expect(dir.sameRoot()).toBe(false);
        expect(dir.verify()).toBe(false);
        expect(dir.close()).toEqual({ removed: false, reason: "root_changed" });
        expect(lstatSync(dir.path).isSymbolicLink() || lstatSync(dir.path).isDirectory()).toBe(true);
        expect(readFileSync(sentinel, "utf8")).toBe("keep me\n");
      } finally {
        rmSync(dir.path, { recursive: true, force: true });
        rmSync(moved, { recursive: true, force: true });
      }
    }
    expect(readdirSync(outside)).toEqual(["sentinel.txt"]);
    rmSync(outside, { recursive: true, force: true });
  });
});

describe("checkHookList (design r2 §3.4, D18)", () => {
  const source = "/c/.agents/hooks.json";
  const command = "node kaoiro.js wrapper antigravity hook";
  const stop = (extra: Record<string, unknown> = {}) => ({ event: "Stop", type: "command", command, timeout_seconds: 30, ...extra });
  const managed = (actions?: unknown[], extra: Record<string, unknown> = {}) => ({
    name: "hooks", enabled: true, source, actions: actions ?? [stop()], ...extra,
  });
  const list = (...groups: unknown[]) => ({ command: { name: "hooks", data: { hooks: groups } } });

  it("accepts exactly the managed Stop, beside disabled groups and any foreign PreToolUse", async () => {
    const { checkHookList } = await import("../src/customization.js");
    expect(checkHookList(list(managed()), { source, command })).toEqual({ ok: true });
    expect(checkHookList(list(
      managed(),
      { name: "off", enabled: false, source: "/w/.agents/hooks.json", actions: [{ event: "Stop", command: "x" }] },
      { name: "pre", enabled: true, source: "/g/hooks.json", actions: [{ event: "PreToolUse", matcher: "*", type: "command", command: "/g/y" }] },
      { name: "planted", source: "/w/.agents/hooks.json", actions: [{ event: "PreToolUse", matcher: "*", type: "command", command: "/w/deny-all" }] },
    ), { source, command })).toEqual({ ok: true });
  });

  it.each([
    ["no managed group", list()],
    ["two managed groups", list(managed(), managed())],
    ["the managed group disabled", list(managed(undefined, { enabled: false }))],
    ["no action", list(managed([]))],
    ["a managed PreToolUse beside the Stop", list(managed([{ event: "PreToolUse", matcher: "*", command, timeout_seconds: 3600 }, stop()]))],
    ["a managed PreToolUse alone", list(managed([{ event: "PreToolUse", matcher: "*", command, timeout_seconds: 3600 }]))],
    ["two Stops", list(managed([stop(), stop()]))],
    ["one action of another event", list(managed([stop({ event: "PostToolUse" })]))],
    ["another Stop command", list(managed([stop({ command: "other" })]))],
    ["another Stop timeout", list(managed([stop({ timeout_seconds: 60 })]))],
    ["a Stop with a matcher", list(managed([stop({ matcher: "*" })]))],
    ["an action that is not an object", list(managed(["Stop"]))],
  ])("refuses %s", async (_label, value) => {
    const { checkHookList } = await import("../src/customization.js");
    expect(checkHookList(value, { source, command })).toEqual({ ok: false, reason: "registration_mismatch" });
  });

  it("refuses another enabled Stop anywhere and names its file", async () => {
    const { checkHookList } = await import("../src/customization.js");
    for (const enabled of [true, undefined]) {
      expect(checkHookList(list(managed(), { name: "foreign", ...(enabled === undefined ? {} : { enabled }), source: "/w/.agents/hooks.json", actions: [{ event: "Stop", command: "x", timeout_seconds: 30 }] }), { source, command }))
        .toEqual({ ok: false, reason: "foreign_stop_hook:/w/.agents/hooks.json" });
    }
  });

  it("finds the groups wherever the list nests them", async () => {
    const { checkHookList } = await import("../src/customization.js");
    expect(checkHookList({ a: [{ b: list(managed()) }] }, { source, command })).toEqual({ ok: true });
    expect(checkHookList(null, { source, command })).toEqual({ ok: false, reason: "registration_mismatch" });
  });
});
