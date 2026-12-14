import "../../scripts/test/fixtures/test-isolation.mjs";
// runner/deploy/kaoiro-runner-unit.sh (issue #1573): replaces an installed
// systemd user unit with the render of its own release's template.
//
// WHAT IS PINNED HERE: the script's own decisions and the files it leaves
// behind — what it refuses, what it backs up, the order of replace and
// reload, each restore stage, the trap, and the inputs it accepts. The user
// service manager is a fake that keeps a "loaded" copy of the unit: a
// daemon-reload copies the unit file into it, and `show` answers from it.
// The fake mirrors the systemd 255 behaviour the script relies on (a reload
// exits 0 even when the file does not load; NeedDaemonReload says whether the
// file differs from what is loaded; ExecStart carries run-time fields).
//
// WHAT IS NOT PINNED HERE: that real systemd behaves that way. That was
// measured with disposable units and is recorded in
// docs/evidence/deployment/runner-unit-reload.md; the live check there runs
// this script against a real user manager.
//
// HOME is always an owned temp dir, and the fake reports the unit's
// FragmentPath as a fixed path under it, so no case can reach the real
// ~/.config/systemd/user.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { revisionOf, runScript, writeReleaseTree } from "./releaseFixture.js";

const commonScript = fileURLToPath(
  new URL("../deploy/kaoiro-runner-common.sh", import.meta.url),
);
const repoTemplate = fileURLToPath(
  new URL("../deploy/kaoiro-runner.service", import.meta.url),
);
const repoTool = fileURLToPath(
  new URL("../deploy/kaoiro-runner-unit.sh", import.meta.url),
);

const SERVICE = "kaoiro-runner";
const isRoot = process.getuid?.() === 0;

interface FakeOptions {
  /** Shell run at each daemon-reload before the unit is "loaded"; `$n` is
   *  the 1-based reload count. `exit 1` makes that reload fail. */
  onReload?: string;
  /** Shell run at each `show`; `$n` is the 1-based show count. */
  onShow?: string;
}

describe("kaoiro-runner-unit.sh (issue #1573)", () => {
  let dir: string;
  let root: string;
  let home: string;
  let unitDir: string;
  let unitPath: string;
  let state: string;
  let fake: string;
  const A = revisionOf("unit-a");
  const B = revisionOf("unit-b");
  const C = revisionOf("unit-c");

  const sha = (path: string): string =>
    createHash("sha256").update(readFileSync(path)).digest("hex");
  const template = (id: string): string =>
    join(root, "releases", id, "deploy", "kaoiro-runner.service");
  const tool = (id: string): string =>
    join(root, "releases", id, "deploy", "kaoiro-runner-unit.sh");
  const renderUnit = (templatePath: string, installRoot = root): string => {
    const result = runScript("sh", ["-c", '. "$1"; kaoiro_render_systemd_unit "$2" "$3"',
      "sh", commonScript, installRoot, templatePath], {}, "render");
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout;
  };
  const baseTemplate = (): string => readFileSync(repoTemplate, "utf8");

  /** Installs `content` as the unit file AND as what the manager has loaded. */
  const installUnit = (content: string): void => {
    writeFileSync(unitPath, content);
    writeFileSync(join(state, "loaded"), content);
  };

  const writeFake = (options: FakeOptions = {}): string => {
    const path = join(dir, "bin", "systemctl");
    const lines = [
      "#!/bin/sh",
      `state=${JSON.stringify(state)}`,
      `unit=${JSON.stringify(unitPath)}`,
      `printf '%s\\n' "$*" >> "$state/calls"`,
      'count() { n=$(( $(cat "$state/$1" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$state/$1"; }',
      'case "$*" in',
      '  "--user daemon-reload")',
      "    count reloads",
      `    ${options.onReload ?? ":"}`,
      '    cp "$unit" "$state/loaded"',
      "    exit 0 ;;",
      '  "--user show "*)',
      "    count shows",
      `    ${options.onShow ?? ":"}`,
      '    if [ -f "$state/override" ]; then cat "$state/override"; exit 0; fi',
      "    shift 3",
      "    while [ $# -gt 0 ]; do",
      '      if [ "$1" != -p ]; then shift; continue; fi',
      "      case $2 in",
      '        LoadState) if grep -q "^ExecStart=" "$state/loaded"; then echo LoadState=loaded; else echo LoadState=bad-setting; fi ;;',
      '        NeedDaemonReload) if cmp -s "$unit" "$state/loaded"; then echo NeedDaemonReload=no; else echo NeedDaemonReload=yes; fi ;;',
      "        FragmentPath) printf 'FragmentPath=%s\\n' \"$(cat \"$state/fragment\")\" ;;",
      // Run-time fields that differ on every call, as on a real manager.
      "        ExecStart) p=$(sed -n 's/^ExecStart=//p' \"$state/loaded\" | tr -d '\"'); printf 'ExecStart={ path=%s ; argv[]=%s ; ignore_errors=no ; start_time=[%s] ; stop_time=[n/a] ; pid=%s ; code=(null) ; status=0/0 }\\n' \"$p\" \"$p\" \"$(date +%s%N)\" \"$$\" ;;",
      '        OOMPolicy) if [ -f "$state/oom" ]; then v=$(cat "$state/oom"); else v=$(sed -n "s/^OOMPolicy=//p" "$state/loaded"); fi; printf "OOMPolicy=%s\\n" "${v:-stop}" ;;',
      "        *) printf '%s=fake\\n' \"$2\" ;;",
      "      esac",
      "      shift 2",
      "    done",
      "    exit 0 ;;",
      "esac",
      "exit 0",
    ];
    writeFileSync(path, lines.join("\n") + "\n");
    chmodSync(path, 0o755);
    return path;
  };

  const run = (
    args: string[] = [],
    env: Record<string, string | undefined> = {},
    script = tool(B),
  ) =>
    runScript(script, ["--install-dir", root, "--service", SERVICE, ...args],
      { HOME: home, KAOIRO_SYSTEMCTL: fake, ...env });

  const calls = (): string[] =>
    existsSync(join(state, "calls"))
      ? readFileSync(join(state, "calls"), "utf8").split("\n").filter((l) => l !== "")
      : [];
  const reloads = (): number => calls().filter((c) => c === "--user daemon-reload").length;
  const backups = (): string[] =>
    existsSync(join(root, "unit-backups")) ? readdirSync(join(root, "unit-backups")) : [];
  /** This script's temp files are dot files in the unit directory. */
  const leftovers = (): string[] => readdirSync(unitDir).filter((n) => n.startsWith("."));

  const expectUntouched = (unitSha: string): void => {
    expect(sha(unitPath)).toBe(unitSha);
    expect(reloads()).toBe(0);
    expect(backups()).toEqual([]);
    expect(leftovers()).toEqual([]);
    expect(existsSync(join(root, ".lock.unit"))).toBe(false);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kaoiro-release-unit-"));
    root = join(dir, "install-root");
    home = join(dir, "home");
    unitDir = join(home, ".config", "systemd", "user");
    unitPath = join(unitDir, `${SERVICE}.service`);
    state = join(dir, "state");
    for (const d of [join(root, "releases"), unitDir, state, join(dir, "bin")]) {
      mkdirSync(d, { recursive: true });
    }
    writeReleaseTree(join(root, "releases", A), A);
    writeReleaseTree(join(root, "releases", B), B, {
      extraFiles: { "deploy/kaoiro-runner.service": baseTemplate() + "# changed in B\n" },
    });
    symlinkSync(`releases/${A}`, join(root, "current"));
    writeFileSync(join(state, "fragment"), unitPath);
    installUnit(renderUnit(template(A)));
    fake = writeFake();
  });

  afterEach(() => {
    if (existsSync(unitDir)) chmodSync(unitDir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  });

  it("leaves an up-to-date unit alone", () => {
    const before = sha(unitPath);
    const result = run([], {}, tool(A));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("is up to date");
    expectUntouched(before);
  });

  it("replaces the unit, keeps a verified backup and reloads once", () => {
    const old = readFileSync(unitPath, "utf8");
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(unitPath, "utf8")).toBe(renderUnit(template(B)));
    const saved = backups();
    expect(saved).toHaveLength(1);
    const backup = join(root, "unit-backups", saved[0] ?? "");
    expect(readFileSync(backup, "utf8")).toBe(old);
    expect(statSync(join(root, "unit-backups")).mode & 0o777).toBe(0o700);
    expect(result.stdout).toBe(`${backup}\n`);
    expect(reloads()).toBe(1);
    expect(result.stderr).toContain(`is the render of release ${A}`);
    expect(result.stderr).toContain("kaoiro-runner-unit: before: OOMPolicy=");
    expect(result.stderr).toContain("kaoiro-runner-unit: after: OOMPolicy=");
    // The run-time fields are cut from the recorded ExecStart.
    expect(result.stderr).not.toContain("start_time=");
    expect(leftovers()).toEqual([]);
    expect(existsSync(join(root, ".lock.unit"))).toBe(false);
  });

  it("accepts a unit that a non-current installed release renders", () => {
    writeReleaseTree(join(root, "releases", C), C, {
      extraFiles: { "deploy/kaoiro-runner.service": baseTemplate() + "# from C\n" },
    });
    installUnit(renderUnit(template(C)));
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain(`is the render of release ${C}`);
    expect(readFileSync(unitPath, "utf8")).toBe(renderUnit(template(B)));
  });

  it.each([
    ["a directory whose name is not a release id", "not-a-release", "dir"],
    ["a symlinked release directory", revisionOf("unit-link"), "dir-link"],
    ["a release whose template is a symlink", revisionOf("unit-tpl-link"), "template-link"],
  ])("does not count %s as an installed release", (_label, name, shape) => {
    const outside = join(dir, "outside");
    mkdirSync(join(outside, "deploy"), { recursive: true });
    const content = baseTemplate() + "# outside\n";
    writeFileSync(join(outside, "deploy", "kaoiro-runner.service"), content);
    const entry = join(root, "releases", name);
    if (shape === "dir") {
      mkdirSync(join(entry, "deploy"), { recursive: true });
      writeFileSync(join(entry, "deploy", "kaoiro-runner.service"), content);
    } else if (shape === "dir-link") {
      symlinkSync(outside, entry);
    } else {
      mkdirSync(join(entry, "deploy"), { recursive: true });
      symlinkSync(join(outside, "deploy", "kaoiro-runner.service"),
        join(entry, "deploy", "kaoiro-runner.service"));
    }
    installUnit(renderUnit(join(outside, "deploy", "kaoiro-runner.service")));
    const before = sha(unitPath);
    const result = run();
    expect(result.status, result.stderr).toBe(78);
    expectUntouched(before);
    if (shape === "template-link") {
      expect(result.stderr).toContain(`release ${name} has no template to compare with; skipped`);
    }
  });

  it("refuses a hand-edited unit without printing it, and --replace-modified replaces it", () => {
    const edited = readFileSync(unitPath, "utf8") + "Environment=KAOIRO_SECRET_VALUE=do-not-print\n";
    installUnit(edited);
    const before = sha(unitPath);

    const refused = run();
    expect(refused.status, refused.stderr).toBe(78);
    expect(refused.stderr).toContain("may carry local edits");
    expect(refused.stderr).not.toContain("do-not-print");
    expectUntouched(before);

    const replaced = run(["--replace-modified"]);
    expect(replaced.status, replaced.stderr).toBe(0);
    expect(replaced.stderr).not.toContain("do-not-print");
    expect(readFileSync(unitPath, "utf8")).toBe(renderUnit(template(B)));
    const saved = backups();
    expect(saved).toHaveLength(1);
    expect(readFileSync(join(root, "unit-backups", saved[0] ?? ""), "utf8")).toBe(edited);
  });

  it("names a reference release that has no template and still refuses", () => {
    writeReleaseTree(join(root, "releases", C), C, {
      omit: ["deploy/kaoiro-runner.service"],
    });
    installUnit(readFileSync(unitPath, "utf8") + "# local\n");
    const before = sha(unitPath);
    const result = run();
    expect(result.status, result.stderr).toBe(78);
    expect(result.stderr).toContain(`release ${C} has no template to compare with; skipped`);
    expectUntouched(before);
  });

  it("refuses when no release is installed at all", () => {
    rmSync(join(root, "releases"), { recursive: true });
    mkdirSync(join(dir, "tool"));
    for (const name of ["kaoiro-runner-unit.sh", "kaoiro-runner-common.sh"]) {
      writeFileSync(join(dir, "tool", name), readFileSync(join(fileURLToPath(
        new URL("../deploy", import.meta.url)), name)));
    }
    chmodSync(join(dir, "tool", "kaoiro-runner-unit.sh"), 0o755);
    writeFileSync(join(dir, "tool", "kaoiro-runner.service"), baseTemplate() + "# new\n");
    const before = sha(unitPath);
    const result = run([], {}, join(dir, "tool", "kaoiro-runner-unit.sh"));
    expect(result.status, result.stderr).toBe(78);
    expectUntouched(before);
  });

  it.each([
    ["its own template is missing", () => rmSync(template(B))],
    ["its own template is empty", () => writeFileSync(template(B), "")],
    ["the render keeps a placeholder", () =>
      writeFileSync(template(B), baseTemplate() + "Environment=X=@@UNKNOWN_PLACEHOLDER@@\n")],
  ])("fails with the unit untouched when %s", (_label, damage) => {
    damage();
    const before = sha(unitPath);
    const result = run();
    expect(result.status, result.stderr).toBe(70);
    expect(result.stderr).toContain("is unchanged");
    expectUntouched(before);
  });

  it("restores the unit with its mtime when the reload fails", () => {
    fake = writeFake({ onReload: '[ "$n" -ne 1 ] || exit 1' });
    const before = sha(unitPath);
    const mtime = statSync(unitPath, { bigint: true }).mtimeNs;
    const result = run();
    expect(result.status, result.stderr).toBe(70);
    expect(result.stderr).toContain("daemon-reload failed");
    expect(result.stderr).toContain("the previous unit is restored and loaded");
    expect(sha(unitPath)).toBe(before);
    expect(statSync(unitPath, { bigint: true }).mtimeNs).toBe(mtime);
    expect(reloads()).toBe(2);
    expect(backups()).toHaveLength(1);
    expect(result.stdout).toBe("");
    expect(leftovers()).toEqual([]);
    expect(existsSync(join(root, ".lock.unit"))).toBe(false);
  });

  it.each([
    ["the new unit does not load", "did not load (LoadState=bad-setting)", () =>
      writeFileSync(template(B), baseTemplate().replace(/^ExecStart=.*\n/m, ""))],
    ["ExecStart leaves current", "does not go through", () =>
      writeFileSync(template(B), baseTemplate().replace(/^ExecStart=.*$/m,
        "ExecStart=/opt/elsewhere/kaoiro-runner-launch.sh"))],
  ])("restores the unit when the reload exits 0 but %s", (_label, reason, damage) => {
    damage();
    const before = sha(unitPath);
    const result = run();
    expect(result.status, result.stderr).toBe(70);
    expect(result.stderr).toContain(reason);
    expect(result.stderr).toContain("the previous unit is restored and loaded");
    expect(sha(unitPath)).toBe(before);
    expect(reloads()).toBe(2);
  });

  it("restores the unit when FragmentPath changes on reload", () => {
    fake = writeFake({ onReload: [
      `if [ "$n" -eq 1 ]; then echo /elsewhere/${SERVICE}.service > "$state/fragment";`,
      `else printf '%s' ${JSON.stringify(unitPath)} > "$state/fragment"; fi`,
    ].join(" ") });
    const before = sha(unitPath);
    const result = run();
    expect(result.status, result.stderr).toBe(70);
    expect(result.stderr).toContain("is now loaded from /elsewhere/");
    expect(result.stderr).toContain("the previous unit is restored and loaded");
    expect(sha(unitPath)).toBe(before);
  });

  it.skipIf(isRoot)("reports a failed file restore and leaves the new render (skipped as root)", () => {
    fake = writeFake({ onReload: `chmod 500 ${JSON.stringify(unitDir)}; exit 1` });
    const result = run();
    expect(result.status, result.stderr).toBe(70);
    expect(result.stderr).toContain("file restore FAILED");
    expect(readFileSync(unitPath, "utf8")).toBe(renderUnit(template(B)));
    expect(backups()).toHaveLength(1);
  });

  it("reports an unconfirmed reload after the file is restored", () => {
    fake = writeFake({ onReload: "exit 1" });
    const before = sha(unitPath);
    const result = run();
    expect(result.status, result.stderr).toBe(70);
    expect(result.stderr).toContain("daemon-reload failed: what systemd has loaded is NOT confirmed");
    expect(sha(unitPath)).toBe(before);
    expect(reloads()).toBe(2);
  });

  it("reports values that differ from the record after the restore", () => {
    fake = writeFake({ onReload: '[ "$n" -ne 1 ] || exit 1; [ "$n" -ne 2 ] || echo kill > "$state/oom"' });
    const before = sha(unitPath);
    const result = run();
    expect(result.status, result.stderr).toBe(70);
    expect(result.stderr).toContain("do NOT match those recorded before the change");
    expect(result.stderr).toContain("after restore: OOMPolicy=kill");
    expect(sha(unitPath)).toBe(before);
  });

  it.each([
    // Every other field passes, so only the LoadState check can refuse.
    ["the unit is not loaded", 78, () =>
      writeFileSync(join(state, "override"),
        `LoadState=bad-setting\nNeedDaemonReload=no\nFragmentPath=${unitPath}\nExecStart=\n`)],
    // Still loadable, so only the NeedDaemonReload check can refuse.
    ["a reload is pending", 78, () =>
      writeFileSync(join(state, "loaded"), readFileSync(unitPath, "utf8") + "# pending\n")],
    ["the unit is loaded from elsewhere", 78, () =>
      writeFileSync(join(state, "fragment"), `/etc/systemd/user/${SERVICE}.service`)],
    ["the unit file is a symlink", 78, () => {
      renameSync(unitPath, join(dir, "real.service"));
      symlinkSync(join(dir, "real.service"), unitPath);
    }],
  ])("refuses before any change when %s", (_label, status, setup) => {
    setup();
    const before = sha(unitPath);
    const result = run();
    expect(result.status, result.stderr).toBe(status);
    expectUntouched(before);
  });

  it("fails when the manager cannot be read", () => {
    fake = writeFake({ onShow: "exit 1" });
    const before = sha(unitPath);
    const result = run();
    expect(result.status, result.stderr).toBe(70);
    expect(result.stderr).toContain("cannot read");
    expectUntouched(before);
  });

  it("never touches a drop-in", () => {
    const dropIns = `${unitPath}.d`;
    mkdirSync(dropIns);
    writeFileSync(join(dropIns, "local.conf"), "[Service]\nEnvironment=LOCAL=1\n");
    const before = sha(join(dropIns, "local.conf"));
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(readdirSync(dropIns)).toEqual(["local.conf"]);
    expect(sha(join(dropIns, "local.conf"))).toBe(before);
  });

  it("refuses a held lock with 75 and leaves the lock", () => {
    mkdirSync(join(root, ".lock.unit"));
    const before = sha(unitPath);
    const result = run();
    expect(result.status, result.stderr).toBe(75);
    expect(existsSync(join(root, ".lock.unit"))).toBe(true);
    expect(sha(unitPath)).toBe(before);
    expect(reloads()).toBe(0);
  });

  it.each([
    ["a missing install root", () => ["--install-dir", join(dir, "missing")]],
    ["a root without current", () => {
      rmSync(join(root, "current"));
      return [];
    }],
  ])("reports %s as 78, not as a held lock", (_label, prepare) => {
    const extra = prepare();
    const result = runScript(tool(B), ["--install-dir", root, "--service", SERVICE, ...extra],
      { HOME: home, KAOIRO_SYSTEMCTL: fake });
    expect(result.status, result.stderr).toBe(78);
    expect(calls()).toEqual([]);
    expect(existsSync(join(root, ".lock.unit"))).toBe(false);
  });

  it("accepts a service name with its .service suffix", () => {
    const result = run(["--service", `${SERVICE}.service`]);
    expect(result.status, result.stderr).toBe(0);
    expect(calls().filter((c) => c.startsWith("--user show "))
      .every((c) => c.startsWith(`--user show ${SERVICE}.service -p`))).toBe(true);
  });

  it.each([["../x"], ["a/b"], ["-x"], [".hidden"], ["x\ny"], [""], ["a b"]])(
    "rejects the service name %j before reading anything",
    (name) => {
      const result = run(["--service", name]);
      expect(result.status, result.stderr).toBe(64);
      expect(calls()).toEqual([]);
    },
  );

  it.each([
    ["a relative install root", "relative/root", 64],
    ["the root directory", "/", 64],
    ["a root with a newline", "/tmp/a\nb", 64],
  ])("rejects %s", (_label, value, status) => {
    const result = run(["--install-dir", value]);
    expect(result.status, result.stderr).toBe(status);
    expect(calls()).toEqual([]);
  });

  it("treats a trailing slash on the install root as the same root", () => {
    const result = run(["--install-dir", `${root}//`]);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(unitPath, "utf8")).toBe(renderUnit(template(B)));
  });

  it.each([
    ["unset", undefined],
    ["relative", "relative/home"],
  ])("refuses a HOME that is %s", (_label, value) => {
    const result = run([], { HOME: value });
    expect(result.status, result.stderr).toBe(78);
    expect(calls()).toEqual([]);
  });

  it("works from the repository checkout as well as from a release", () => {
    // The repo copy renders the repo template, which release A also ships.
    const result = run([], {}, repoTool);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("is up to date");
  });

  describe("signals", () => {
    const waitFor = async (path: string, label: string): Promise<void> => {
      for (let i = 0; i < 400; i += 1) {
        if (existsSync(path)) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`timed out waiting for ${label}`);
    };
    /** Blocks the fake at the chosen call until the test has signalled the
     *  script, so the signal lands at a known point. */
    const block = `: > "$state/reached"; while [ ! -e "$state/proceed" ]; do sleep 0.05; done`;
    const runAndSignal = async (): Promise<{ status: number | null; stderr: string }> => {
      const child = spawn(tool(B), ["--install-dir", root, "--service", SERVICE], {
        env: { ...process.env, HOME: home, KAOIRO_SYSTEMCTL: fake },
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
      await waitFor(join(state, "reached"), "the blocked systemctl call");
      child.kill("SIGTERM");
      writeFileSync(join(state, "proceed"), "");
      return { status: await closed, stderr };
    };

    it("TERM before the replace leaves the unit and cleans up", async () => {
      fake = writeFake({ onShow: `[ "$n" -ne 1 ] || { ${block}; }` });
      const before = sha(unitPath);
      const result = await runAndSignal();
      expect(result.status, result.stderr).toBe(143);
      expectUntouched(before);
    }, 20_000);

    it("TERM between the replace and the read-back puts the backup file back", async () => {
      fake = writeFake({ onReload: `[ "$n" -ne 1 ] || { ${block}; }` });
      const before = sha(unitPath);
      const mtime = statSync(unitPath, { bigint: true }).mtimeNs;
      const result = await runAndSignal();
      expect(result.status, result.stderr).toBe(143);
      expect(result.stderr).toContain("the previous unit file is back");
      expect(sha(unitPath)).toBe(before);
      expect(statSync(unitPath, { bigint: true }).mtimeNs).toBe(mtime);
      expect(backups()).toHaveLength(1);
      expect(leftovers()).toEqual([]);
      expect(existsSync(join(root, ".lock.unit"))).toBe(false);
    }, 20_000);
  });
});
