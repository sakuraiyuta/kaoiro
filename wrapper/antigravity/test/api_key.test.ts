import "../../../scripts/test/fixtures/test-isolation.mjs";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readAntigravityApiKey } from "../src/api_key.js";

const roots: string[] = [];

function tempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `kaoiro-agy-key-${label}-`));
  roots.push(dir);
  return dir;
}

function writeKeyFile(dir: string, name: string, content: string, mode = 0o600): string {
  const filePath = join(dir, name);
  writeFileSync(filePath, content, "utf8");
  chmodSync(filePath, mode);
  return filePath;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of roots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("readAntigravityApiKey", () => {
  it("reads a 0600 regular file and trims leading/trailing newlines", () => {
    const dir = tempDir("valid");
    const file = writeKeyFile(dir, "key.txt", "dummy-key-value-123\r\n", 0o600);

    expect(readAntigravityApiKey(file)).toEqual({
      ok: true,
      apiKey: "dummy-key-value-123",
    });
  });

  it("rejects relative, empty, whitespace-only, and NUL-containing paths", () => {
    for (const bad of ["relative/key.txt", "", "   ", "/tmp/key\0.txt"]) {
      const res = readAntigravityApiKey(bad);
      expect(res.ok).toBe(false);
    }
  });

  it("rejects a symbolic link via O_NOFOLLOW", () => {
    const dir = tempDir("symlink");
    const target = writeKeyFile(dir, "target.txt", "dummy-secret-symlink", 0o600);
    const link = join(dir, "link.txt");
    symlinkSync(target, link);

    const res = readAntigravityApiKey(link);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toContain("ELOOP");
      expect(res.reason).not.toContain("dummy-secret-symlink");
    }
  });

  it("rejects a directory", () => {
    const dir = tempDir("dir");
    mkdirSync(join(dir, "subdir"), { mode: 0o700 });

    const res = readAntigravityApiKey(join(dir, "subdir"));
    expect(res.ok).toBe(false);
  });

  it("rejects a FIFO without hanging (child process with timeout)", () => {
    const dir = tempDir("fifo");
    const fifo = join(dir, "key.fifo");
    const mkfifo = spawnSync("mkfifo", ["-m", "0600", fifo], { encoding: "utf8" });
    if (mkfifo.status !== 0) {
      throw new Error(`mkfifo failed: ${mkfifo.stderr}`);
    }

    const builtModule = resolve(import.meta.dirname, "../dist/api_key.js");
    const probe = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { readAntigravityApiKey } from ${JSON.stringify(builtModule)};
         const res = readAntigravityApiKey(${JSON.stringify(fifo)});
         process.stdout.write(JSON.stringify(res));`,
      ],
      { encoding: "utf8", timeout: 15_000 },
    );

    expect(probe.signal).toBeNull();
    expect(probe.status).toBe(0);
    const parsed = JSON.parse(probe.stdout) as { ok: boolean; reason?: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.reason).toContain("regular file");
  }, 20_000);

  it("rejects group-readable (0640) and world-readable (0644) permissions", () => {
    const dir = tempDir("perms");
    const p640 = writeKeyFile(dir, "k640.txt", "secret-perm-640\n", 0o640);
    const p644 = writeKeyFile(dir, "k644.txt", "secret-perm-644\n", 0o644);

    const r640 = readAntigravityApiKey(p640);
    const r644 = readAntigravityApiKey(p644);
    expect(r640.ok).toBe(false);
    expect(r644.ok).toBe(false);
    if (!r640.ok) expect(r640.reason).not.toContain("secret-perm-640");
    if (!r644.ok) expect(r644.reason).not.toContain("secret-perm-644");
  });

  it("rejects a file not owned by the current user", () => {
    const dir = tempDir("uid");
    const file = writeKeyFile(dir, "key.txt", "secret-owner-check\n", 0o600);
    const actualUid = process.getuid?.() ?? 1000;
    vi.spyOn(process as { getuid: () => number }, "getuid").mockReturnValue(
      actualUid + 1,
    );

    const res = readAntigravityApiKey(file);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toContain("owned");
      expect(res.reason).not.toContain("secret-owner-check");
    }
  });

  it("rejects empty, oversized, whitespace-only, multiline, and NUL payloads without leaking content", () => {
    const dir = tempDir("content");
    const cases: Array<{ name: string; content: string }> = [
      { name: "empty", content: "" },
      { name: "newline-only", content: "\n\r\n" },
      { name: "whitespace-only", content: "   \t  \n" },
      { name: "multiline", content: "secret-line-1\nsecret-line-2\n" },
      { name: "embedded-cr", content: "secret-part1\rsecret-part2" },
      { name: "nul-byte", content: "secret-before\0secret-after\n" },
      { name: "oversized", content: `oversized-${"x".repeat(4100)}` },
    ];

    for (const c of cases) {
      const file = writeKeyFile(dir, `${c.name}.txt`, c.content, 0o600);
      const res = readAntigravityApiKey(file);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).not.toContain("secret-");
        expect(res.reason).not.toContain("oversized-");
      }
    }
  });
});
