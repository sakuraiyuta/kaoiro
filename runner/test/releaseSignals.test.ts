import "../../scripts/test/fixtures/test-isolation.mjs";
// INT, TERM and a vanished output reader while a deploy script runs
// (issue #1930). A stub acts while the script waits for it, which fixes the
// moment. GROUP_INT reaches the whole process group, as Ctrl-C does.
import { spawn } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  readlinkSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeReleaseTarball, revisionOf, writeReleaseTree }
  from "./releaseFixture.js";

const A = revisionOf("signal-a"), B = revisionOf("signal-b");
const TERM = 'kill -TERM "$SCRIPT_PID"';
const GROUP_INT = 'kill -s INT -- "-$SCRIPT_PID"';
const node = `exec "${process.execPath}" "$@"`;

describe("deploy scripts under signals (issue #1930)", {
  timeout: 120_000,
}, () => {
  let dir: string, root: string;

  const stub = (name: string, body: string): void => writeFileSync(
    join(dir, "bin", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  /** Runs `act` in the first call whose arguments match `pattern`. */
  const once = (pattern: string, act: string): string =>
    `case "$*" in ${pattern}) [ -e "${dir}/hit" ] ||
      { : > "${dir}/hit"; ${act}; } ;; esac\n`;
  /** Logs each completed stop and start, after `before` ran. */
  const systemctl = (before = ""): void => stub("systemctl", `${before}
case "$*" in
  *"show -p"*) echo "${root}/current/deploy/x" ;;
  *is-active*) exit 3 ;;
  *" stop "*) echo stop >> "${dir}/calls" ;;
  *" start "*|*enable*) echo start >> "${dir}/calls" ;;
esac`);
  const calls = (): string[] =>
    readFileSync(join(dir, "calls"), "utf8").split("\n").slice(0, -1);
  const links = (): (string | undefined)[] => ["current", "previous"]
    .map(name => existsSync(join(root, name))
      ? readlinkSync(join(root, name)).replace("releases/", "") : undefined);
  const locks = (): string[] =>
    readdirSync(root).filter(name => name.startsWith(".lock."));

  /** The exit status, or the signal that ended the script. Stops reading its
   *  output once a stub creates `hold`, then creates `reader-gone`. */
  const run = (script: string, ...args: string[]): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const path = fileURLToPath(
        new URL(`../deploy/kaoiro-runner-${script}.sh`, import.meta.url));
      const child = spawn("/bin/sh", ["-c",
        'SCRIPT_PID=$$; export SCRIPT_PID; exec "$0" "$@"', path, ...args,
        "--install-dir", root], { detached: true, env: {
        ...process.env, HOME: dir, PATH: `${dir}/bin:${process.env.PATH}`,
        KAOIRO_NODE: join(dir, "bin/node"), KAOIRO_UNAME: "Linux",
        KAOIRO_SYSTEMCTL: join(dir, "bin/systemctl"), KAOIRO_RUNNER_DIR: dir,
        KAOIRO_RUNNER_ENV: join(dir, "runner.env"),
      } });
      const output = [child.stdout.resume(), child.stderr.resume()];
      const poll = setInterval(() => {
        if (!existsSync(join(dir, "hold"))) return;
        for (const stream of output) stream.destroy();
        writeFileSync(join(dir, "reader-gone"), "");
      }, 10);
      child.on("error", reject);
      child.on("exit", (code, signal) => {
        clearInterval(poll);
        resolve(signal ?? code);
      });
    });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kaoiro-release-signals-"));
    root = join(dir, "root");
    for (const name of ["bin", "work"]) mkdirSync(join(dir, name));
    for (const name of ["calls", "runner.env"]) {
      writeFileSync(join(dir, name), "");
    }
    writeFileSync(join(dir, "runner.config.json"), "{}");
    writeReleaseTree(join(root, "releases", A), A);
    symlinkSync(`releases/${A}`, join(root, "current"));
    systemctl();
    stub("node", node);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const tarball = (dirty = false): string =>
    makeReleaseTarball(join(dir, "work"), B, { dirty });

  it.each([["update", "INT", 130], ["update", "TERM", 143],
    ["bootstrap", "INT", 130], ["bootstrap", "TERM", 143],
  ])("%s ends on %s during install", async (kind, signal, exit) => {
    stub("node",
      once("*verify-release*", `kill -${signal} "$SCRIPT_PID"`) + node);
    const args = kind === "update" ? ["--tarball", tarball()] : [tarball()];
    expect(await run(kind, ...args)).toBe(exit);
    expect(calls()).toEqual([]);
    expect(links()).toEqual([A, undefined]);
    expect(locks()).toEqual([]);
  });

  it.each(["stop", "start"])(
    "update starts the runner again after Ctrl-C during %s", async phase => {
      systemctl(once(`*" ${phase} "*`, GROUP_INT));
      const status = await run("update", "--tarball", tarball());
      expect(calls()).toEqual(["stop", "start"]);
      expect(status).toBe(0);
      expect(links()).toEqual([B, A]);
      expect(locks()).toEqual([]);
    });

  // The rmdir comes after the last output of the switch inside an update.
  it.each([["update", "node", '*"engines "*'],
    ["update", "systemctl", '*"stop "*'], ["update", "rmdir", "*/.lock.links"],
    ["switch", "node", '*"current "*'],
  ])("%s finishes after its reader ends in %s %s",
    async (kind, name, pattern) => {
      const hold = once(pattern, `: > "${dir}/hold"
        while [ ! -e "${dir}/reader-gone" ]; do sleep 0.02; done`);
      if (name === "systemctl") systemctl(hold);
      else stub(name, hold + (name === "node" ? node : 'exec /bin/rmdir "$@"'));
      if (kind === "switch") writeReleaseTree(join(root, "releases", B), B);
      const status = await run(kind,
        ...(kind === "switch" ? [B] : ["--tarball", tarball()]));
      expect(existsSync(join(dir, "reader-gone"))).toBe(true);
      expect(calls()).toEqual(kind === "switch" ? [] : ["stop", "start"]);
      expect(links()).toEqual([B, A]);
      expect(status).toBe(1); // The release id cannot be printed.
      expect(locks()).toEqual([]);
    });

  it("switch holds the links lock past TERM until both links moved", async () => {
    writeReleaseTree(join(root, "releases", B), B);
    stub("node", `case "$*" in
  *symlinkSync*"/previous "*) "${process.execPath}" "$@"; ${TERM}; exit 0 ;;
  *symlinkSync*"/current "*) ls -A "${root}" | grep lock >> "${dir}/calls" ;;
esac\n${node}`);
    const status = await run("switch", B);
    expect(calls()).toEqual([".lock.links"]);
    expect(status).toBe(0);
    expect(links()).toEqual([B, A]);
    expect(locks()).toEqual([]);
  });

  it.each([["update", "update"], ["switch", "links"],
    ["bootstrap", "bootstrap"], ["install", "install"],
    ["install", "update"], ["install", "links"],
  ])("%s releases .lock.%s when TERM follows mkdir", async (kind, lock) => {
    const dirty = kind === "install" && lock !== "install";
    const id = dirty ? `${B}-dirty` : B;
    if (dirty || kind === "switch") {
      writeReleaseTree(join(root, "releases", id), B, { dirty });
    }
    stub("mkdir", `/bin/mkdir "$@" || exit\n${once(`*/.lock.${lock}`, TERM)}`);
    const args = kind === "switch" ? [B] : kind === "update"
      ? ["--tarball", tarball()] : [tarball(dirty)];
    if (dirty) args.push("--allow-dirty");
    const status = await run(kind, ...args);
    expect(existsSync(join(dir, "hit"))).toBe(true);
    expect(locks()).toEqual([]);
    expect(status).toBe(0);
  });
});
