import "../../scripts/test/fixtures/test-isolation.mjs";
// runner/deploy/kaoiro-runner-update.sh (issue #219).
//
// WHAT IS AND IS NOT MEASURED HERE. The acceptance criterion is "stopping
// the caller's runner does not stop the update", and the mechanism that
// delivers it is CGROUP separation, not process-group separation.
// systemd.kill(5) defaults to KillMode=control-group — "all remaining
// processes in the control group of this unit will be killed on unit stop" —
// so a process that merely left the caller's process group while staying in
// the runner service's cgroup still dies with it. What escapes is being a
// transient SERVICE unit: systemd-run(1) says such a command "will run in a
// clean and detached execution environment, with the service manager as its
// parent process".
//
// So the evidence splits three ways:
//
//   1. PRIMARY, pinned here: the argv handed to systemd-run is the one that
//      produces such a unit — --user, --no-block, a fixed --unit, and
//      crucially NO --scope (a scope inherits the caller's execution
//      environment and runs synchronously), no PartOf, no --collect. If the
//      invocation is wrong, systemd's guarantee never applies in the first
//      place.
//   2. PRIMARY, pinned here: our worker's own ordering and failure
//      behaviour — nothing stops before the release is prepared, the switch
//      lands between stop and start, and a refusal that is decidable early
//      happens before the stop.
//   3. NOT pinned here: that systemd actually puts such a unit in its own
//      cgroup, independent of the caller. Measuring that needs the host's
//      real user systemd instance — which supervises the very runner an
//      agent running this suite lives under. It is an operator step with a
//      disposable caller unit, written up in
//      docs/operations/runner-service-verification.md.
//
// The process-group survival test below is AUXILIARY. It shows the worker
// completes after its caller is killed, which is necessary but not
// sufficient: it says nothing about cgroups. It is kept because it would
// catch a worker that died of a broken pipe or an inherited signal
// disposition, not because it establishes self-stop safety.
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  makeReleaseTarball,
  revisionOf,
  runScript,
  writeReleaseTree,
} from "./releaseFixture.js";

const updateScript = fileURLToPath(
  new URL("../deploy/kaoiro-runner-update.sh", import.meta.url),
);

const SERVICE = "kaoiro-runner";
const UPDATE_UNIT = "kaoiro-runner-update";

interface SystemctlStubOptions {
  /** What `systemctl show -p ExecStart --value <service>` reports. */
  execStart: string;
  show?: { text: string; status: number };
  resetStatus?: number;
  /** Shell fragment run when the stub is called with `stop`. */
  onStop?: string;
  /** Shell fragment run when the stub is called with `start`. */
  onStart?: string;
}

describe("kaoiro-runner-update.sh (issue #219)", () => {
  let dir: string;
  let root: string;
  let work: string;
  let bin: string;
  let calls: string;
  const A = revisionOf("update-a");
  const B = revisionOf("update-b");

  const readCalls = (): string[] =>
    existsSync(calls)
      ? readFileSync(calls, "utf8").split("\n").filter((l) => l !== "")
      : [];

  const writeStub = (name: string, body: string): string => {
    const path = join(bin, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };

  const systemctlStub = (options: SystemctlStubOptions): string =>
    writeStub(
      "systemctl-stub",
      [
        // Each call records what `current` pointed at WHEN it was made, so
        // the ordering of stop / switch / start is observable from one log
        // instead of inferred from the order two separate signals happened
        // to land in.
        `printf '%s :: %s\\n' "$*" "$(readlink ${JSON.stringify(join(root, "current"))} 2>/dev/null || echo none)" >> ${JSON.stringify(calls)}`,
        `case "$*" in`,
        `  *"show -p ExecStart"*)`,
        `    printf '%s\\n' '${options.show?.text ??
          "{ path=" + options.execStart + " ; argv[]=" + options.execStart +
          " ; ignore_errors=no }"}'`,
        `    exit ${options.show?.status ?? 0} ;;`,
        `  *" reset-failed "*) exit ${options.resetStatus ?? 0} ;;`,
        `  *" stop "*)`,
        `    ${options.onStop ?? ":"}`,
        `    ;;`,
        `  *" start "*)`,
        `    ${options.onStart ?? ":"}`,
        `    ;;`,
        `esac`,
        `exit 0`,
      ].join("\n"),
    );

  /** Records systemd-run's argv, one element per line, and does not run
   *  anything. */
  const recordingSystemdRun = (log: string): string =>
    writeStub(
      "systemd-run-record",
      [
        `for a in "$@"; do printf '%s\\n' "$a" >> ${JSON.stringify(log)}; done`,
        `exit 0`,
      ].join("\n"),
    );

  const seedRelease = (revision: string): void => {
    writeReleaseTree(join(root, "releases", revision), revision);
  };

  const runUpdate = (
    args: string[],
    env: Record<string, string | undefined>,
  ) => runScript(updateScript, ["--install-dir", root, "--service", SERVICE, ...args], env);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kaoiro-release-update-"));
    root = join(dir, "install-root");
    work = join(dir, "work");
    bin = join(dir, "bin");
    calls = join(dir, "systemctl-calls");
    mkdirSync(join(root, "releases"), { recursive: true });
    mkdirSync(work, { recursive: true });
    mkdirSync(bin, { recursive: true });
    seedRelease(A);
    symlinkSync(`releases/${A}`, join(root, "current"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const goodExecStart = () => `${root}/current/deploy/kaoiro-runner-launch.sh`;

  it.each(["", "-a", ".a", "a*", "a?", "a[b]", "a@b", "a b", "a\n",
    "a.service.service", "é"])("rejects nonliteral service %j", service => {
    const log = join(dir, "queued");
    const result = runUpdate(["--tarball", "file", "--detach",
      "--service", service, "--service", SERVICE], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
      KAOIRO_SYSTEMD_RUN: recordingSystemdRun(log),
    });
    expect(result.status).toBe(64);
    expect(readCalls()).toEqual([]);
    expect(existsSync(log)).toBe(false);
  });

  it.each(["a-1.:_2", "a-1.:_2.service"])(
    "normalizes %s for reset, queue and the worker", service => {
      const log = join(dir, "queued");
      const archive = makeReleaseTarball(work, B);
      const env = {
        KAOIRO_SYSTEMCTL: systemctlStub({
          execStart: goodExecStart(), resetStatus: 1,
        }),
        KAOIRO_SYSTEMD_RUN: recordingSystemdRun(log),
      };
      const command = runUpdate(["--tarball", archive,
        "--service", service, "--detach"], env);
      expect(command.status, command.stderr).toBe(0);
      expect(command.stderr).toContain("ENQUEUED");
      const argv = readFileSync(log, "utf8").trimEnd().split("\n");
      expect(argv).toContain("--unit=a-1.:_2-update");
      const worker = argv.slice(argv.indexOf("--") + 1);
      expect(worker.slice(0, 5)).toEqual([updateScript, "--install-dir",
        root, "--service", "a-1.:_2.service"]);
      const result = runScript(updateScript, worker.slice(1), env);
      expect(result.status, result.stderr).toBe(0);
      expect(readCalls().map(line => line.split(" :: ")[0])).toEqual([
        "--user reset-failed -- a-1.:_2-update.service",
        "--user show -p ExecStart --value -- a-1.:_2.service",
        "--user stop -- a-1.:_2.service", "--user start -- a-1.:_2.service",
      ]);
    },
  );

  it.each(["override", "explicit", "config", "data", "dirname", "uname",
    "arch", "empty OS", "config OS"])("stops before reset on bad %s", kind => {
    const log = join(dir, "queued");
    if (kind === "dirname") writeStub("dirname",
      `printf '%s\\n' "${join(updateScript, "..")}"; exit 9`);
    writeStub("uname", kind === "arch" ? "echo x86_64; exit 9" :
      kind === "empty OS" ? "exit 0" : "echo Linux; exit 9");
    if (kind === "arch") writeStub("curl", "exit 99");
    const args = kind === "arch" ? ["--from-release", "v2026.11.20.1"]
      : ["--tarball", "file"];
    if (kind === "explicit") args.push("--install-dir", "-p");
    const result = runScript(updateScript, [...args, "--detach"], {
      PATH: bin + ":" + process.env.PATH, HOME: dir,
      KAOIRO_UNAME: ["uname", "empty OS", "config OS"].includes(kind)
        ? undefined : "Linux",
      KAOIRO_RUNNER_INSTALL_DIR: kind === "override" ? "-p"
        : ["uname", "empty OS", "data"].includes(kind) ? undefined : root,
      KAOIRO_RUNNER_DIR: kind === "config" ? dir + "\n" : undefined,
      XDG_DATA_HOME: "-data",
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
      KAOIRO_SYSTEMD_RUN: recordingSystemdRun(log),
    });
    if (kind === "arch") {
      expect(result.stderr).toContain("cannot determine architecture");
    }
    expect(result.status).toBe(kind === "dirname" ? 9 :
      ["uname", "empty OS", "config OS", "arch"].includes(kind) ? 78 : 64);
    expect(readCalls()).toEqual([]);
    expect(existsSync(log)).toBe(false);
  });

  it.each(["matching failure", "partial failure", "empty", "wrong"])(
    "checks private show output before install: %s", kind => {
      const status = kind.endsWith("failure") ? 9 : 0;
      const text = kind === "empty" ? "" : (kind === "matching failure"
        ? goodExecStart() : "/other") + " inert-unit-argument";
      const ctl = systemctlStub({ execStart: "", show: { text, status } });
      const control = runScript(ctl, ["--user", "show", "-p", "ExecStart"]);
      expect(control.stdout.trim()).toBe(text);
      expect(control.status).toBe(status);
      rmSync(calls);
      const result = runScript(join(root, "current/deploy",
        "kaoiro-runner-update.sh"), ["--tarball", "unused"],
      { KAOIRO_SYSTEMCTL: ctl, KAOIRO_RUNNER_INSTALL_DIR: root });
      expect(result.status).toBe(status ? 70 : 78);
      expect(result.stderr).toContain(
        "systemctl --user cat -- " + SERVICE + ".service",
      );
      expect(result.stdout).not.toContain("inert-unit-argument");
      expect(result.stderr).not.toContain("inert-unit-argument");
      expect(result.stderr).not.toContain("installing");
      expect(readCalls()).toHaveLength(1);
    },
  );

  it.each(["", "a\r", "a\n", "-config"])(
    "refuses an invalid worker path %j before cleanup", path => {
      const stale = join(root, ".staging.build.old");
      mkdirSync(stale);
      const result = runUpdate(["--tarball", "file",
        ...(path ? [] : ["--install-dir", path])], {
        KAOIRO_RUNNER_DIR: path, KAOIRO_SYSTEMCTL: systemctlStub({
          execStart: goodExecStart(),
        }),
      });
      expect(result.status, result.stderr).toBe(64);
      expect(readCalls()).toEqual([]);
      expect(existsSync(stale)).toBe(true);
    },
  );

  it.each(["update", "bootstrap"])(
    "checks the installed ID before engine acquisition in %s", kind => {
      const name = `kaoiro-runner-${kind}.sh`;
      for (const file of [name, "kaoiro-runner-common.sh"]) {
        copyFileSync(join(updateScript, "..", file), join(bin, file));
      }
      writeStub("kaoiro-runner-install.sh", "echo invalid");
      writeFileSync(join(dir, "runner.env"), "");
      const result = runScript(join(bin, name), ["--install-dir", root,
        ...(kind === "update" ? ["--tarball"] : []), "unused"], {
        HOME: dir, KAOIRO_RUNNER_DIR: dir, KAOIRO_UNAME: "Linux",
        KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
      });
      expect(result.status, result.stderr).toBe(70);
      expect(result.stderr).toContain("invalid installed release ID");
      expect(readCalls().some(c => c.includes(" stop "))).toBe(false);
    },
  );

  it("uses the default config directory for a detached worker", () => {
    const log = join(dir, "argv"), home = join(dir, "a home");
    const result = runUpdate(["--tarball", "file", "--detach"], {
      HOME: home, KAOIRO_UNAME: undefined, KAOIRO_RUNNER_DIR: undefined,
      XDG_CONFIG_HOME: undefined, KAOIRO_SYSTEMD_RUN: recordingSystemdRun(log),
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });
    expect(result.status, result.stderr).toBe(0);
    const folder = process.platform === "darwin"
      ? "Library/Application Support" : ".config";
    expect(readFileSync(log, "utf8").split("\n"))
      .toContain("--setenv=KAOIRO_RUNNER_DIR=" + join(home, folder, "kaoiro"));
  });

  // Observe each helper before a caller can remap its failure status.
  it.each([
    ["kaoiro_preflight_build_format", 78],
    ["kaoiro_verify_release_tree", 78],
    ["kaoiro_symlink_swap", 78],
    ["kaoiro_codex_state", 78],
    ["kaoiro_identity_attests_revision", 1],
    ["kaoiro_read_machine_identity", 1],
  ] as const)("checks node lookup in %s", (helper, status) => {
    const common = join(updateScript, "..", "kaoiro-runner-common.sh");
    const missing = join(dir, "missing-node");
    if (helper === "kaoiro_read_machine_identity") {
      mkdirSync(join(root, "deploy"));
      writeFileSync(join(root, "deploy", "kaoiro-runner-launch.sh"),
        "#!/bin/sh\necho legacy\n", { mode: 0o755 });
    }
    const result = runScript("sh", ["-c", '. "$1"; "$2" "$3" "$4" no',
      "lookup", common, helper, root, A], {
      KAOIRO_NODE: missing, KAOIRO_RUNNER_DIR: dir,
      KAOIRO_RUNNER_ENV: join(dir, "no-env"),
    });
    expect(result.status, result.stderr).toBe(status);
    expect(result.stderr).toContain("node not found: " + missing);
  });

  it("checks the env source even inside conditional preflight", () => {
    const envFile = join(dir, "settings");
    // The engine installer reads first. Disable errexit on the second
    // read so it cannot mask a missing check of the dot command itself.
    writeFileSync(envFile, `if [ -f "${dir}/first" ]; then
  touch "${dir}/second"
  set +e
  return 9
else
  touch "${dir}/first"
fi\n`);
    const result = runUpdate(["--tarball", makeReleaseTarball(work, B)], {
      KAOIRO_RUNNER_ENV: envFile,
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });
    expect(result.status, result.stderr).toBe(78);
    expect(result.stderr).toContain("Target build format refused");
    expect(existsSync(join(dir, "second"))).toBe(true);
    expect(readCalls().filter(c => c.includes(" stop "))).toEqual([]);
  });

  describe("published runner release", () => {
    const tag = "v2026.11.20.1";
    const version = tag.slice(1);
    const name = "kaoiro-runner-" + tag + "-linux-x64.tar.gz";
    const assetUrl = "https://github.com/sakuraiyuta/kaoiro/releases/download/"
      + tag + "/" + name;

    const fileFor = (buildVersion: string, revision = B) =>
      makeReleaseTarball(mkdtempSync(join(work, "release-")), revision, {
        buildVersion, buildBranch: "develop",
      });

    const checksumFor = (archive: string) =>
      createHash("sha256").update(readFileSync(archive)).digest("hex")
        + "  " + name + "\n";

    const configureCurl = (
      archive: string, checksum: string, response = "200",
    ) => {
      const sidecar = join(dir, "sidecar");
      writeFileSync(sidecar, checksum);
      writeStub("curl", [
        "set -eu",
        "while [ $# -gt 0 ]; do",
        '  case "$1" in',
        '    --output) out=$2; shift 2 ;;',
        '    --) url=$2; break ;;',
        '    *) shift ;;',
        "  esac",
        "done",
        'case "$url" in',
        "  '" + assetUrl + ".sha256') cp " + JSON.stringify(sidecar)
          + ' "$out"; printf 200 ;;',
        "  '" + assetUrl + "') cp " + JSON.stringify(archive)
          + ' "$out"; printf ' + JSON.stringify(response) + " ;;",
        "  *) exit 99 ;;",
        "esac",
      ].join("\n"));
    };

    const releaseEnv = () => ({
      PATH: bin + ":" + process.env.PATH,
      KAOIRO_UNAME: "Linux",
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });

    const expectRefused = (status: number | null) => {
      expect(status).toBe(70);
      expect(readCalls().filter((line) => / (stop|start) /.test(line))).toEqual([]);
      expect(readlinkSync(join(root, "current"))).toBe("releases/" + A);
      expect(existsSync(join(root, "previous"))).toBe(false);
      expect(readdirSync(root).filter((entry) => entry.startsWith(".staging.")))
        .toEqual([]);
      expect(existsSync(join(root, ".lock.update"))).toBe(false);
    };

    it.each([
      ["missing v", ["2026.11.20.1"], "Linux", 64],
      ["invalid day", ["v2026.02.30.1"], "Linux", 64],
      ["multiple lines", [tag + "\nextra"], "Linux", 64],
      ["duplicate", [tag, "--from-release", tag], "Linux", 64],
      ["dirty", [tag, "--allow-dirty"], "Linux", 64],
      ["archive", [tag, "--tarball", "/fixture"], "Linux", 64],
      ["empty archive", [tag, "--tarball", ""], "Linux", 64],
      ["checkout", [tag, "--from-repo", "/fixture"], "Linux", 64],
      ["target", [tag, "--target", ""], "Linux", 64],
      ["Darwin", [tag], "Darwin", 64],
      ["missing Node", [tag], "Linux", 78],
    ] as const)("refuses %s before queue", (kind, args, os, status) => {
      const log = join(dir, "queued-argv");
      const result = runUpdate(["--detach", "--from-release", ...args], {
        ...releaseEnv(),
        KAOIRO_UNAME: os,
        KAOIRO_NODE: kind === "missing Node" ? join(bin, "missing") : undefined,
        KAOIRO_SYSTEMD_RUN: recordingSystemdRun(log),
      });
      expect(result.status, result.stderr).toBe(status);
      expect(readCalls()).toEqual([]);
      expect(existsSync(log)).toBe(false);
    });

    it.each(["missing archive", "multiple lines", "CRLF", "basename",
      "digest", "timeout"])("rejects %s before invoking install", (kind) => {
      const archive = fileFor(version);
      const correct = checksumFor(archive);
      const checksum = kind === "multiple lines" ? correct + "\n"
        : kind === "CRLF" ? correct.replace(/\n$/, "\r\n")
        : kind === "basename" ? correct.replace(name, "other.tar.gz")
        : kind === "digest" ? "0".repeat(64) + correct.slice(64) : correct;
      configureCurl(archive, checksum, kind === "missing archive" ? "404" : "200");
      if (kind === "timeout") {
        writeStub("curl", "echo 'test redirect query=fixture-marker' >&2; exit 28");
      }
      const result = runUpdate(["--from-release", tag], releaseEnv());
      expectRefused(result.status);
      expect(result.stderr).not.toContain("installing");
      expect(result.stderr).not.toContain("fixture-marker");
      expect(readdirSync(join(root, "releases"))).toEqual([A]);
      if (kind === "timeout") {
        configureCurl(archive, "", "404");
        const retry = runUpdate(["--from-release", tag], releaseEnv());
        expectRefused(retry.status);
        expect(retry.stderr).toContain("HTTP 404");
      }
    });

    it.each(["other tag", "untagged", "installed version"])(
      "rejects %s without placing a tree or refreshing its mtime", (kind) => {
        const revision = kind === "other tag" ? revisionOf("another-tag") : B;
        const installed = join(root, "releases", B);
        const old = new Date("2025-01-02T00:00:00Z");
        if (kind === "installed version") {
          writeReleaseTree(installed, B, {
            buildVersion: "untagged", buildBranch: "develop",
          });
          utimesSync(installed, old, old);
        }
        const other = kind === "other tag" ? "2026.11.20.2" : "untagged";
        const archive = fileFor(kind === "installed version" ? version : other,
          revision);
        configureCurl(archive, checksumFor(archive));
        const result = runUpdate(["--from-release", tag], releaseEnv());
        expectRefused(result.status);
        expect(result.stderr).toContain("Expected release version " + version);
        if (kind === "installed version") {
          expect(statSync(installed).mtimeMs).toBe(old.getTime());
        } else {
          expect(readdirSync(join(root, "releases"))).toEqual([A]);
        }
      },
    );

    it("refuses a held update lock before downloading", () => {
      const download = join(dir, "download-attempted");
      writeStub("curl", `: > ${JSON.stringify(download)}; exit 99`);
      mkdirSync(join(root, ".lock.update"));
      const result = runUpdate(["--from-release", tag], releaseEnv());
      expect(result.status, result.stderr).toBe(75);
      expect(existsSync(download)).toBe(false);
      expect(readCalls()).toEqual([]);
      expect(readdirSync(join(root, "releases"))).toEqual([A]);
    });

    it.each([false, true])(
      "uses the tagged archive after a refusal (detach=%s)", async (detach) => {
        const previous = fileFor("untagged");
        configureCurl(previous, checksumFor(previous));
        expectRefused(runUpdate(["--from-release", tag], releaseEnv()).status);
        expect(readdirSync(join(root, "releases"))).toEqual([A]);

        const archive = fileFor(version);
        configureCurl(archive, checksumFor(archive));
        const server = createServer((_request, response) => {
          response.setHeader("Content-Type", "application/json");
          response.end(JSON.stringify({
            status: "ok", build_identity_formats: ["landing-calver-v1"],
          }));
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        try {
          const address = server.address();
          if (!address || typeof address === "string") {
            throw new Error("missing loopback address");
          }
          const config = join(dir, "runner.json");
          writeFileSync(config, JSON.stringify({
            server_url: "ws://127.0.0.1:" + address.port + "/runner",
          }));
          const env = {
            ...process.env, ...releaseEnv(), KAOIRO_RUNNER_CONFIG: config,
            KAOIRO_RUNNER_SERVER_URL: "", CODEX_HOME: join(dir, "codex-home"),
            KAOIRO_RUNNER_ENV: join(dir, "absent.env"),
          };
          const args = ["--from-release", tag, "--install-dir", root,
            "--service", SERVICE];
          const queued = join(dir, "queued-argv");
          const command = detach ? runUpdate(["--detach", "--from-release", tag], {
            ...env, KAOIRO_SYSTEMD_RUN: recordingSystemdRun(queued),
          }) : null;
          let worker = [updateScript, ...args];
          if (command !== null) {
            expect(command.status, command.stderr).toBe(0);
            expect(readlinkSync(join(root, "current"))).toBe("releases/" + A);
            const argv = readFileSync(queued, "utf8").trimEnd().split("\n");
            worker = argv.slice(argv.indexOf("--") + 1);
            expect(worker.slice(-2)).toEqual(["--from-release", tag]);
          }
          const [entry, ...workerArgs] = worker;
          if (!entry) throw new Error("missing update worker");
          const result = await promisify(execFile)(entry, workerArgs, { env });
          expect(result.stdout.trim()).toBe(B);
          expect(readlinkSync(join(root, "current"))).toBe("releases/" + B);
          expect(readlinkSync(join(root, "previous"))).toBe("releases/" + A);
          expect(readCalls().some((line) => line.includes(" stop "))).toBe(true);
          expect(readdirSync(root).filter((entry) => entry.startsWith(".staging.")))
            .toEqual([]);
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      },
    );
  });


  it("closes the engine process environment after sourcing runner.env", () => {
    const envFile = join(dir, "runner.env"), sourced = join(dir, "sourced");
    const resultFile = join(dir, "child.json"), preload = join(dir, "preload.cjs");
    const marker = join(dir, "preloaded"), tree = join(root, "releases", B);
    writeFileSync(preload, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`);
    writeFileSync(envFile, `KAOIRO_RUNNER_TOKEN=from_fixture\n: > '${sourced}'\n`);
    const entry = `import {writeFileSync} from 'node:fs';
const allowed = new Set(['PATH', 'KAOIRO_RUNNER_CONFIG',
  'KAOIRO_CODEX_NATIVE_IDENTITY']);
const env = Object.fromEntries(Object.entries(process.env).map(([key, value]) =>
  [key, allowed.has(key) ? value : '<redacted>']));
writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify({
  env, argv: process.argv.slice(2)
}));`;
    writeReleaseTree(tree, B, { extraFiles: { "dist/kaoiro.js": entry } });
    const result = runScript(join(tree, "deploy/kaoiro-runner-engines.sh"),
      ["install", "--install-dir", root], {
        KAOIRO_RUNNER_DIR: dir, KAOIRO_RUNNER_ENV: envFile,
        KAOIRO_RUNNER_CONFIG: join(dir, "runner.config.json"),
        KAOIRO_NODE: process.execPath, EXTRA_SECRET: "inert",
        NODE_OPTIONS: `--require=${preload}`,
      });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(sourced)).toBe(true);
    expect(existsSync(marker)).toBe(false);
    const child = JSON.parse(readFileSync(resultFile, "utf8"));
    expect(Object.keys(child.env).sort()).toEqual([
      "KAOIRO_CODEX_NATIVE_IDENTITY", "KAOIRO_RUNNER_CONFIG", "PATH",
    ]);
    expect(child.env.PATH).toBe(process.env.PATH);
    expect(child.env.KAOIRO_RUNNER_CONFIG).toBe(join(dir, "runner.config.json"));
    expect(resolve(child.env.KAOIRO_CODEX_NATIVE_IDENTITY))
      .toBe(join(tree, "dist/codex-native.json"));
    expect(child.argv).toEqual(["engines", "install", "--install-dir", root]);
  });

  it("stops before the service when acquisition fails", () => {
    const entry = `
if (process.argv[2] === "engines") { process.exit(1); }
globalThis.__kaoiroStubEntry = true;
await import("./cli.js");
`;
    const archive = makeReleaseTarball(work, B, {
      extraFiles: { "dist/kaoiro.js": entry },
    });
    const result = runUpdate(["--tarball", archive], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });
    expect(result.status).not.toBe(0);
    expect(readCalls().some((line) => line.includes(" stop "))).toBe(false);
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${A}`);
  });

  it("runs the candidate acquisition before stopping the service", () => {
    const marker = join(dir, "acquired");
    const entry = `
if (process.argv[2] === "engines") {
  const fs = await import("node:fs");
  fs.writeFileSync(${JSON.stringify(marker)}, "acquired");
  process.exit(0);
}
globalThis.__kaoiroStubEntry = true;
await import("./cli.js");
`;
    const archive = makeReleaseTarball(work, B, {
      extraFiles: { "dist/kaoiro.js": entry },
    });
    const result = runUpdate(["--tarball", archive], {
      KAOIRO_SYSTEMCTL: systemctlStub({
        execStart: goodExecStart(),
        onStop: `[ -f ${JSON.stringify(marker)} ] || exit 66`,
      }),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(marker, "utf8")).toBe("acquired");
    expect(readCalls().some((line) => line.includes(" stop "))).toBe(true);
  });

  it("keeps the engine script away from the inherited home configuration", () => {
    const home = join(dir, "home");
    const config = join(home, ".config", "kaoiro");
    const marker = join(dir, "sourced");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "runner.env"), `: > '${marker}'\n`);
    const old = process.env.KAOIRO_RUNNER_ENV;
    delete process.env.KAOIRO_RUNNER_ENV;
    try {
      const script = fileURLToPath(new URL("../deploy/kaoiro-runner-engines.sh", import.meta.url));
      const result = runScript(script, ["install", "--install-dir", root], {
        HOME: home, XDG_CONFIG_HOME: join(home, ".config"),
        KAOIRO_RUNNER_DIR: undefined, KAOIRO_RUNNER_CONFIG: join(dir, "missing.json"),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (old === undefined) delete process.env.KAOIRO_RUNNER_ENV;
      else process.env.KAOIRO_RUNNER_ENV = old;
    }
  });

  it("refuses a candidate without the engines script before stopping", () => {
    const missing = "deploy/kaoiro-runner-engines.sh";
    const archive = makeReleaseTarball(work, B, {
      omit: [missing], dropManifestEntries: [missing],
    });
    const result = runUpdate(["--tarball", archive], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });
    expect(result.status).toBe(78);
    expect(result.stderr).toContain("candidate engines script missing");
    expect(readCalls().some((line) => line.includes(" stop "))).toBe(false);
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${A}`);
  });

  it.each([true, false])("checks the live server format before stop (supported=%s)", async (supported) => {
    const server = createServer((_request, response) => {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ status: "ok", build_identity_formats: supported
        ? ["legacy-calver", "landing-calver-v1"] : ["legacy-calver"] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing loopback address");
      const config = join(dir, "runner.config.json");
      writeFileSync(config, JSON.stringify({ server_url: `ws://127.0.0.1:${address.port}/runner` }));
      const archive = makeReleaseTarball(work, B, { buildVersion: "2026.10.09.2", buildBranch: "develop" });
      const result = await new Promise<{ status: number | null; stderr: string }>((resolve) => {
        const child = spawn(updateScript, ["--install-dir", root, "--service", SERVICE, "--tarball", archive], {
          env: { ...process.env, KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
            KAOIRO_RUNNER_CONFIG: config, KAOIRO_RUNNER_SERVER_URL: "", KAOIRO_RUNNER_ENV: join(dir, "absent.env") },
          stdio: ["ignore", "ignore", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
        child.on("close", (status) => resolve({ status, stderr }));
      });
      expect(result.status, result.stderr).toBe(supported ? 0 : 78);
      expect(readCalls().some((line) => line.includes(" stop "))).toBe(supported);
      expect(readlinkSync(join(root, "current"))).toBe(`releases/${supported ? B : A}`);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("refuses an untagged production target before stopping the runner", () => {
    const archive = makeReleaseTarball(work, B, {buildVersion:"untagged",buildBranch:"develop"});
    const result = runUpdate(["--tarball",archive], {KAOIRO_SYSTEMCTL:systemctlStub({execStart:goodExecStart()})});
    expect(result.status, result.stderr).toBe(78);
    expect(result.stderr).toContain("completed landing or release tag");
    expect(readCalls().some(line=>line.includes(" stop "))).toBe(false);
    expect(readlinkSync(join(root,"current"))).toBe(`releases/${A}`);
  });

  describe("--detach の systemd-run 起動契約", () => {
    it("caller から独立させる引数で queue し、自分では作業しない", () => {
      const log = join(dir, "systemd-run-argv");
      const archive = makeReleaseTarball(work, B);

      const result = runUpdate(["--tarball", archive, "--detach"], {
        KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
        KAOIRO_SYSTEMD_RUN: recordingSystemdRun(log),
      });

      expect(result.status).toBe(0);
      const argv = readFileSync(log, "utf8").split("\n").filter((l) => l !== "");

      // Runs against the USER manager (the runner is a user unit, ADR-0023)
      // and returns as soon as the job is queued — the two properties the
      // caller's survival depends on.
      expect(argv).toContain("--user");
      expect(argv).toContain("--no-block");
      expect(argv).toContain("--expand-environment=no");
      // A fixed unit name, so `systemctl --user status` has somewhere to
      // look: a detached run cannot report back, and the journal is the only
      // record of what happened.
      expect(argv).toContain(`--unit=${UPDATE_UNIT}`);

      // THE CGROUP IS WHAT MATTERS, NOT THE PROCESS GROUP. systemd.kill(5)
      // defaults to KillMode=control-group — "all remaining processes in the
      // control group of this unit will be killed on unit stop" — so leaving
      // the caller's process group buys nothing on its own. What buys
      // independence is being a transient SERVICE unit, which systemd-run(1)
      // says "will run in a clean and detached execution environment, with
      // the service manager as its parent process". Hence:
      //
      // --scope must be ABSENT. A transient scope is run by systemd-run
      // itself, "will thus inherit the execution environment of the caller",
      // and is synchronous — it would put the update straight back inside
      // the unit that is about to be stopped, and could not combine with
      // --no-block at all.
      expect(argv).not.toContain("--scope");
      // Nothing may tie the transient unit's lifetime to the runner service.
      // PartOf would propagate the runner's stop into the updater by a
      // different route.
      expect(argv.filter((a) => a.includes("PartOf"))).toEqual([]);
      expect(argv.filter((a) => a.includes("BindsTo"))).toEqual([]);
      // --collect would garbage-collect the finished unit and take the
      // result with it — and the journal of that unit is the ONLY place a
      // detached run's outcome appears.
      expect(argv).not.toContain("--collect");

      // The environment is forwarded explicitly (a transient unit inherits
      // the user manager's, not this shell's), and no secret rides along.
      expect(argv.some((a) => a.startsWith("--setenv=PATH="))).toBe(true);
      expect(argv.some((a) => a.includes("TOKEN"))).toBe(false);

      // `--` separates systemd-run's own options from the command, so a
      // path that begins with `-` cannot be read as an option.
      const separator = argv.indexOf("--");
      expect(separator).toBeGreaterThan(0);
      expect(argv[separator + 1]).toBe(updateScript);
      const worker = argv.slice(separator + 2);
      expect(worker).toContain("--tarball");
      expect(worker).toContain(archive);
      expect(worker).not.toContain("--detach");

      // Queuing is ALL it does: the service is still up and untouched.
      expect(readCalls().filter((c) => c.includes(" stop "))).toEqual([]);
      expect(readCalls().filter((c) => c.includes(" start "))).toEqual([]);
      expect(readlinkSync(join(root, "current"))).toBe(`releases/${A}`);

      // And it does not claim to have done anything. --no-block means the
      // start request "is only verified and enqueued" (systemd-run(1)), so
      // this process returns before the update has STARTED — a "done" here
      // would be a claim the exit status cannot support.
      expect(result.stderr).toContain("ENQUEUED");
      expect(result.stderr).toContain(`${UPDATE_UNIT}.service`);
      expect(result.stderr).toContain("reports nothing about the outcome");
      expect(result.stderr).toContain("journalctl --user");
      expect(result.stderr).not.toMatch(/\b(done|success|succeeded|completed)\b/i);
    });

    it("queue に失敗したら ENQUEUED を出さずに落ちる", () => {
      // もも review must-fix 3: `--no-block` means this command returns
      // before the update has even STARTED, so "ENQUEUED" is the only thing
      // it can honestly claim — and it may claim it only once systemd-run
      // has actually accepted the job. Printing first and `exec`ing second
      // reported a queued update when nothing had been queued. Rolling that
      // ordering back left the suite green, so the ordering itself needs a
      // failing seam to be pinned at all.
      const archive = makeReleaseTarball(work, B);

      const result = runUpdate(["--tarball", archive, "--detach"], {
        KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
        KAOIRO_SYSTEMD_RUN: "/bin/false",
      });

      expect(result.status).toBe(70);
      expect(result.stderr).not.toContain("ENQUEUED");
      expect(result.stderr).toContain("nothing was started");
    });

    it("keeps literal detached argv and excludes ambient credentials", () => {
      const archive = makeReleaseTarball(work, B);
      const literal = join(dir, "archive with spaces $literal %s.tar.gz");
      copyFileSync(archive, literal);
      const log = join(dir, "literal-argv");
      const result = runUpdate(["--tarball", literal, "--detach"], {
        KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
        KAOIRO_SYSTEMD_RUN: recordingSystemdRun(log),
        KAOIRO_RUNNER_TOKEN: "inert-test-token",
        EXTRA_SECRET: "inert-test-secret",
      });
      expect(result.status, result.stderr).toBe(0);
      const argv = readFileSync(log, "utf8").trimEnd().split("\n");
      const command = argv.slice(argv.indexOf("--") + 1);
      expect(command[0]).toBe(updateScript);
      expect(command[command.indexOf("--tarball") + 1]).toBe(literal);
      expect(argv).toContain("--expand-environment=no");
      expect(argv.some(value => /TOKEN|SECRET|inert-test/.test(value))).toBe(false);
      expect(readCalls().some(value => / (stop|start) /.test(value))).toBe(false);
      expect(readlinkSync(join(root, "current"))).toBe(`releases/${A}`);
    });

    it("refuses a missing Node before reset, submission or stop", () => {
      const archive = makeReleaseTarball(work, B), log = join(dir, "missing-node-argv");
      const result = runUpdate(["--tarball", archive, "--detach"], {
        KAOIRO_NODE: join(dir, "missing-node"),
        KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
        KAOIRO_SYSTEMD_RUN: recordingSystemdRun(log),
      });
      expect(result.status).toBe(78);
      expect(result.stderr).not.toContain("ENQUEUED");
      expect(existsSync(log)).toBe(false);
      expect(readCalls()).toEqual([]);
      expect(readlinkSync(join(root, "current"))).toBe(`releases/${A}`);
    });

    it("--allow-dirty は worker 側へ転送される", () => {
      const log = join(dir, "systemd-run-argv");
      const archive = makeReleaseTarball(work, B);

      runUpdate(["--tarball", archive, "--allow-dirty", "--detach"], {
        KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
        KAOIRO_SYSTEMD_RUN: recordingSystemdRun(log),
      });

      const argv = readFileSync(log, "utf8").split("\n").filter((l) => l !== "");
      expect(argv.slice(argv.indexOf("--") + 2)).toContain("--allow-dirty");
    });

    it("forwards --codex-native-change to the worker", () => {
      const log = join(dir, "systemd-run-argv");
      const archive = makeReleaseTarball(work, B);

      const result = runUpdate(["--tarball", archive, "--codex-native-change", "--detach"], {
        KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
        KAOIRO_SYSTEMD_RUN: recordingSystemdRun(log),
      });

      expect(result.status, result.stderr).toBe(0);
      const argv = readFileSync(log, "utf8").split("\n").filter((l) => l !== "");
      expect(argv.slice(argv.indexOf("--") + 2)).toContain("--codex-native-change");
    });

    it("前回の失敗ユニットが残っていても queue できるよう reset-failed する", () => {
      const archive = makeReleaseTarball(work, B);

      runUpdate(["--tarball", archive, "--detach"], {
        KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
        KAOIRO_SYSTEMD_RUN: recordingSystemdRun(join(dir, "argv")),
      });

      expect(
        readCalls().some((c) =>
          c.includes(`reset-failed -- ${UPDATE_UNIT}.service`),
        ),
      ).toBe(true);
    });
  });

  it("補助: 呼び出し元のプロセスグループを SIGKILL しても worker が完走する", async () => {
    // AUXILIARY, not the self-stop evidence — see the file header. `setsid`
    // emulates process-group detachment only; a real runner stop kills by
    // CGROUP (KillMode=control-group), which no stub here reproduces. What
    // this does show is that the worker itself survives losing its caller:
    // it does not die of an inherited signal disposition or a broken pipe
    // to a parent that is gone.
    const archive = makeReleaseTarball(work, B);
    const started = join(dir, "stop-began");
    const proceed = join(dir, "proceed");

    const detachingSystemdRun = writeStub(
      "systemd-run-setsid",
      [
        `while [ "$1" != "--" ]; do shift; done`,
        `shift`,
        `setsid "$@" </dev/null >>${JSON.stringify(join(dir, "worker.log"))} 2>&1 &`,
        `exit 0`,
      ].join("\n"),
    );

    // A file handshake instead of a sleep: the worker blocks inside `stop`
    // until the test has actually killed the caller, so the test cannot pass
    // by winning a race.
    const systemctl = systemctlStub({
      execStart: goodExecStart(),
      onStop: [
        `: > ${JSON.stringify(started)}`,
        `while [ ! -e ${JSON.stringify(proceed)} ]; do sleep 0.05; done`,
      ].join("\n"),
    });

    const callerScript = '"$1" --install-dir "$2" --service "$3" --tarball "$4" --detach && sleep 60';

    // detached: true makes node call setsid(), so the child's pid IS its
    // process-group id and the kill below hits the caller and everything it
    // still holds.
    const caller = spawn("sh", ["-c", callerScript, "sh", updateScript, root, SERVICE, archive], {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        CODEX_HOME: undefined,
        KAOIRO_RUNNER_ENV: join(dir, "absent.env"),
        KAOIRO_SYSTEMCTL: systemctl,
        KAOIRO_SYSTEMD_RUN: detachingSystemdRun,
      },
    });
    const pgid = caller.pid;
    expect(pgid).toBeDefined();

    const waitFor = async (
      path: string,
      label: string,
      settled: (path: string) => boolean = () => true,
    ): Promise<void> => {
      for (let i = 0; i < 400; i += 1) {
        if (existsSync(path) && settled(path)) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`timed out waiting for ${label} (${path})`);
    };

    try {
      await waitFor(started, "the worker to reach the service stop");

      // Kill the caller's ENTIRE process group, the way stopping the runner
      // service kills every process in its cgroup.
      process.kill(-(pgid as number), "SIGKILL");

      writeFileSync(proceed, "");

      // Wait for the worker's OWN completion line, not for an intermediate
      // artifact: `previous` is written before `current` inside the switch,
      // so waiting on it would let this assert mid-switch state.
      await waitFor(
        join(dir, "worker.log"),
        "the worker to produce output",
        (path) => readFileSync(path, "utf8").includes("is running release"),
      );
    } finally {
      try {
        process.kill(-(pgid as number), "SIGKILL");
      } catch {
        // already gone
      }
    }

    // The worker got all the way through: switched, and started the service
    // again — after its caller had been killed.
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${B}`);
    expect(readlinkSync(join(root, "previous"))).toBe(`releases/${A}`);
    expect(readCalls().some((c) => c.includes(" start "))).toBe(true);
  }, 20_000);

  it("stop → switch → start の順序を守る", () => {
    // Each systemctl call logs what `current` pointed at at that moment, so
    // the switch's position between the two is read off one ordered log
    // rather than inferred. Exit 0 from three commands would say nothing
    // about which of them ran while `current` still held the old release.
    const archive = makeReleaseTarball(work, B);

    const result = runUpdate(["--tarball", archive], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });

    expect(result.status).toBe(0);
    const seen = readCalls().filter((c) => !c.includes("show -p ExecStart"));
    const stop = seen.findIndex((c) => c.includes(" stop "));
    const start = seen.findIndex((c) => c.includes(" start "));
    expect(stop).toBeGreaterThanOrEqual(0);
    expect(start).toBeGreaterThan(stop);
    // Still the old release when the service went down...
    expect(seen[stop]).toContain(`:: releases/${A}`);
    // ...and already the new one when it came back up.
    expect(seen[start]).toContain(`:: releases/${B}`);
    expect(readlinkSync(join(root, "previous"))).toBe(`releases/${A}`);
    expect(existsSync(join(root, ".lock.update"))).toBe(false);
    expect(existsSync(join(root, ".lock.links"))).toBe(false);
  });

  it("refuses a different Codex native before the stop unless the operator accepts it", () => {
    const archive = makeReleaseTarball(work, B, { extraFiles: { "node_modules/@openai/codex/vendor/fixture/bin/codex": "#!/bin/sh\nexit 1\n" } });
    const stub = systemctlStub({ execStart: goodExecStart() });

    const refused = runUpdate(["--tarball", archive], { KAOIRO_SYSTEMCTL: stub });
    expect(refused.status).toBe(78);
    expect(refused.stderr).toContain("Codex native pin differs");
    expect(refused.stderr).toContain("--codex-native-change");
    expect(readCalls().filter((c) => / (stop|start) /.test(c))).toEqual([]);
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${A}`);

    // Both the pre-stop check and the switch after the stop need the flag.
    const accepted = runUpdate(["--tarball", archive, "--codex-native-change"],
      { KAOIRO_SYSTEMCTL: stub });
    expect(accepted.status, accepted.stderr).toBe(0);
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${B}`);
    expect(readlinkSync(join(root, "previous"))).toBe(`releases/${A}`);
  });

  it("a held ordinary update lock refuses before prepare or stop", () => {
    mkdirSync(join(root, ".lock.update"));
    const archive = makeReleaseTarball(work, B);
    const result = runUpdate(["--tarball", archive], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });
    expect(result.status).toBe(75);
    expect(readCalls()).toEqual([]);
    expect(existsSync(join(root, "releases", B))).toBe(false);
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${A}`);
  });

  it("refuses replacement while an update holds its lock", () => {
    const chosenDir = join(work, "chosen");
    const rivalDir = join(work, "rival");
    mkdirSync(chosenDir);
    mkdirSync(rivalDir);
    const marker = join(dir, "rival-ran");
    const lockAfter = join(dir, "lock-after");
    const resultFile = join(dir, "rival-status");
    const chosen = makeReleaseTarball(chosenDir, B, { dirty: true });
    const rival = makeReleaseTarball(rivalDir, B, {
      dirty: true,
      extraFiles: {
        "deploy/kaoiro-runner-engines.sh":
          `#!/bin/sh\nprintf 'rival' > ${JSON.stringify(marker)}\nexit 0\n`,
      },
    });
    const installer = resolve(updateScript, "../kaoiro-runner-install.sh");
    expect(runScript(installer, [chosen, "--install-dir", root]).status).toBe(0);
    const deploy = join(dir, "instrumented-deploy");
    cpSync(resolve(updateScript, ".."), deploy, { recursive: true });
    const instrumented = join(deploy, "kaoiro-runner-update.sh");
    const original = readFileSync(instrumented, "utf8");
    const boundary = 'id=$("$deploy_dir/kaoiro-runner-install.sh" "$@")';
    expect(original.split(boundary)).toHaveLength(2);
    const probe = `${boundary}\n` +
      `if test -d ${JSON.stringify(join(root, ".lock.update"))}; ` +
      `then value=held; else value=missing; fi\n` +
      `printf '%s' "$value" > ${JSON.stringify(lockAfter)}\n` +
      `"$deploy_dir/kaoiro-runner-install.sh" ${JSON.stringify(rival)} ` +
      `--install-dir ${JSON.stringify(root)} --allow-dirty >/dev/null 2>&1 ` +
      `&& status=0 || status=$?\nprintf '%s' "$status" > ` +
      `${JSON.stringify(resultFile)}`;
    writeFileSync(instrumented, original.replace(boundary, probe));
    const result = runScript(instrumented,
      ["--install-dir", root, "--service", SERVICE, "--tarball", chosen,
        "--allow-dirty"],
      { KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }) });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(lockAfter, "utf8")).toBe("held");
    expect(readFileSync(resultFile, "utf8"),
      `rival script ran: ${existsSync(marker)}`).toBe("75");
    expect(existsSync(marker)).toBe(false);
  });

  it("dirty な release の activation は、停止する前に拒否する", () => {
    // Reaching this refusal inside the switch would cost an outage that was
    // decidable beforehand: the switch runs after the stop. Building off a
    // dirty tree is the ordinary way to get here.
    const archive = makeReleaseTarball(work, B, { dirty: true });

    const result = runUpdate(["--tarball", archive], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });

    expect(result.status).toBe(78);
    expect(result.stderr).toContain("only a clean 40-hex revision");
    expect(readCalls().filter((c) => c.includes(" stop "))).toEqual([]);
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${A}`);
    // It was still prepared — refusing to ACTIVATE is not refusing to build.
    expect(existsSync(join(root, "releases", `${B}-dirty`))).toBe(true);
  });

  it("--allow-dirty を渡せば dirty release でも切り替わる", () => {
    const archive = makeReleaseTarball(work, B, { dirty: true });

    const result = runUpdate(["--tarball", archive, "--allow-dirty"], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });

    expect(result.status).toBe(0);
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${B}-dirty`);
  });

  it("--from-repo の正常系が最後まで通る", () => {
    // The documented primary update path (docs/operations/runner-update-and-rollback.md
    // 4.6.2). Only its
    // FAILURE case was covered before, which is how a defect that broke
    // every successful --from-repo run got through: update.sh's build
    // staging dir lived under the install root, and the install it then
    // invokes GC'd it as "abandoned" — the two hold different locks, so
    // neither one's exclusivity says anything about the other's dirs.
    const archive = makeReleaseTarball(work, B);
    const repo = join(dir, "fake-repo");
    mkdirSync(join(repo, "scripts"), { recursive: true });
    const builder = join(repo, "scripts", "build-runner-tarball.sh");
    // Mimics the real builder's contract: --out <dir>, one .tar.gz emitted
    // there. Building the real one would need a full pnpm deploy.
    writeFileSync(
      builder,
      [
        "#!/bin/sh",
        "set -eu",
        "out=",
        'while [ $# -gt 0 ]; do',
        '  case "$1" in',
        '    --out) out=$2; shift 2 ;;',
        '    --target) shift 2 ;;',
        '    *) shift ;;',
        "  esac",
        "done",
        `cp ${JSON.stringify(archive)} "$out/"`,
      ].join("\n"),
    );
    chmodSync(builder, 0o755);

    const result = runUpdate(["--from-repo", repo], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(B);
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${B}`);
    expect(readlinkSync(join(root, "previous"))).toBe(`releases/${A}`);
    // The build output is cleaned up, so the next run cannot pick a stale
    // archive out of it.
    expect(readdirSync(root).filter((e) => e.startsWith(".staging."))).toEqual(
      [],
    );
  });

  it.each(["absent", "nonempty"])(
    "reports a failed lock release only when still present: %s", kind => {
      const lock = join(root, ".lock.update");
      const show = writeStub("show", kind === "absent"
        ? `rmdir -- "${lock}"` : `touch "${lock}/held"`);
      const result = runUpdate(["--tarball", "unused"], {
        KAOIRO_SYSTEMCTL: show,
      });
      expect(result.status, result.stderr).toBe(78);
      expect(existsSync(lock)).toBe(kind === "nonempty");
      expect(result.stderr.includes("could not release lock " + lock))
        .toBe(kind === "nonempty");
    },
  );

  it("stops before show when staging cleanup fails", () => {
    const stale = join(root, ".staging.build.old");
    mkdirSync(stale);
    writeStub("rm", `if [ "$3" = "${stale}" ]; then exit 9; fi\n` +
      'exec /bin/rm "$@"');
    const result = runUpdate(["--tarball", "unused"], {
      PATH: bin + ":" + process.env.PATH,
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("removing abandoned staging dir " + stale);
    expect(existsSync(stale)).toBe(true);
    expect(existsSync(join(root, ".lock.update"))).toBe(false);
    expect(readCalls()).toEqual([]);
  });

  it("update は自分の staging だけを GC する", () => {
    // The end-of-run "no .staging.* left" assertions above are satisfied by
    // the EXIT trap alone, so they do not measure the GC at all: with
    // update.sh's prefix argument corrupted, every one of them still passes.
    // Seeding a stale dir BEFORE the run is what makes the prefix
    // observable — the deletion direction from update's own side, which is
    // the half that the install-side test cannot reach.
    const staleBuild = join(root, ".staging.build.99999");
    mkdirSync(staleBuild, { recursive: true });
    // Owned by neither script. Over-widening either glob shows up here.
    const foreign = join(root, ".staging.other.99997");
    mkdirSync(foreign, { recursive: true });

    const result = runUpdate(["--tarball", makeReleaseTarball(work, B)], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });

    expect(result.status).toBe(0);
    expect(existsSync(staleBuild)).toBe(false);
    expect(existsSync(foreign)).toBe(true);
    expect(result.stderr).toContain("abandoned staging dir");
  });

  it("受入条件: build に失敗しても service は止めない", () => {
    const repo = join(dir, "fake-repo");
    mkdirSync(join(repo, "scripts"), { recursive: true });
    const builder = join(repo, "scripts", "build-runner-tarball.sh");
    writeFileSync(builder, "#!/bin/sh\necho 'build blew up' >&2\nexit 1\n");
    chmodSync(builder, 0o755);

    const result = runUpdate(["--from-repo", repo], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });

    expect(result.status).not.toBe(0);
    expect(readCalls().filter((c) => c.includes(" stop "))).toEqual([]);
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${A}`);
    // The staging output is cleaned up rather than left to confuse the next
    // run into picking a stale archive.
    // `.staging.`, not `.build`: update.sh names its build dir
    // `.staging.build.$$`. The earlier literal matched nothing at all, so
    // this assertion passed whether or not the ~1.2 GB dir survived.
    expect(readdirSync(root).filter((e) => e.startsWith(".staging."))).toEqual(
      [],
    );
  });

  it("受入条件: 壊れた tarball でも service は止めない", () => {
    const archive = makeReleaseTarball(work, B, {
      omit: ["node_modules/@kaoiro/claude-code/dist/cli.js"],
    });

    const result = runUpdate(["--tarball", archive], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });

    expect(result.status).not.toBe(0);
    expect(readCalls().filter((c) => c.includes(" stop "))).toEqual([]);
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${A}`);
  });

  it("unit が current 経由で起動していなければ、停止する前に拒否する", () => {
    const archive = makeReleaseTarball(work, B);

    const result = runUpdate(["--tarball", archive], {
      KAOIRO_SYSTEMCTL: systemctlStub({
        execStart: "/home/agent/repos/kaoiro/runner/deploy/kaoiro-runner-launch.sh",
      }),
    });

    expect(result.status).toBe(78);
    expect(result.stderr).toContain("does not launch through");
    expect(readCalls().filter((c) => c.includes(" stop "))).toEqual([]);
  });

  it.each([true, false])("reports recovery start accepted=%s", accepted => {
    // A directory where `previous` belongs makes the symlink swap's
    // rename(2) fail, which is the reachable shape of "the switch did not
    // land".
    mkdirSync(join(root, "previous"));
    const archive = makeReleaseTarball(work, B);

    const result = runUpdate(["--tarball", archive], {
      KAOIRO_SYSTEMCTL: systemctlStub({
        execStart: goodExecStart(), onStart: accepted ? ":" : "exit 9",
      }),
    });

    expect(result.status, result.stderr).toBe(70);
    expect(result.stderr).toContain("switch to");
    expect(result.stderr).toContain(accepted
      ? "recovery start accepted" : "recovery start failed");
    expect(result.stderr).not.toMatch(/was restarted|pruning release/);
    expect(readCalls().filter(c => c.includes(" start "))).toHaveLength(1);
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${A}`);
    const seen = readCalls();
    expect(seen.some((c) => c.includes(" stop "))).toBe(true);
    expect(seen.some((c) => c.includes(" start "))).toBe(true);
    expect(seen.find((c) => c.includes(" start "))).toContain(`:: releases/${A}`);
  });

  it.each(["start", "producer", "empty", "multiline", "object", "legacy"])(
    "does not recover a failed identity via fallback: %s", kind => {
      const value = kind === "object" ? "{broken" : kind === "empty" ? "" :
        kind === "multiline" ? "one\ntwo" : kind === "producer"
          ? JSON.stringify({ revision: B, dirty: false, built_at: "unknown" })
          : "legacy";
      const archive = makeReleaseTarball(work, B, {
        cliPrelude: `if (process.argv.includes("--version")) {
          console.log(${JSON.stringify(value)});
          process.exit(${kind === "producer" ? 9 : 0});
        }\n`,
      });
      const result = runUpdate(["--tarball", archive, "--keep", "1"], {
        KAOIRO_SYSTEMCTL: systemctlStub({
          execStart: goodExecStart(), onStart: kind === "start" ? "exit 9" :
            kind === "legacy"
              ? `echo mismatch > "${root}/current/VERSION"` : ":",
        }),
      });
      expect(result.status, result.stderr).toBe(70);
      expect(result.stderr).toContain("--rollback");
      expect(result.stderr).not.toContain("pruning release");
      expect(result.stdout).toBe("");
    },
  );

  it("起動後の identity が食い違えば rollback 手順を出して失敗する", () => {
    // Staged through the stub cli's --version, not through VERSION or
    // build-info.json. Those two can no longer disagree in an installed tree
    // — install rejects it, before the service is stopped — so the only
    // remaining way to reach this branch is an artifact that RUNS as
    // something other than what its release directory says. Exit 0 from
    // systemctl is not the postcondition; what `current` answers is.
    const archive = makeReleaseTarball(work, B, {
      cliVersionOverride: revisionOf("something-else"),
      cliBuildInfoOverride: { revision: revisionOf("something-else") },
    });

    const result = runUpdate(["--tarball", archive], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });

    expect(result.status).toBe(70);
    expect(result.stderr).toContain("did NOT reach a good state");
    expect(result.stderr).toContain(" --rollback --install-dir ");
    expect(result.stderr).not.toContain("--codex-native-change");
  });

  it("a run with --codex-native-change carries the flag in its rollback hint", () => {
    const archive = makeReleaseTarball(work, B, {
      cliVersionOverride: revisionOf("something-else"),
      cliBuildInfoOverride: { revision: revisionOf("something-else") },
    });

    const result = runUpdate(["--tarball", archive, "--codex-native-change"], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });

    expect(result.status).toBe(70);
    expect(result.stderr).toContain(" --rollback --codex-native-change --install-dir ");
  });

  it("識別ラベルの表記が変わっても、revision を attest していれば成功する", () => {
    // The verifier ALWAYS ships in the release being replaced, so an update
    // that changes the operator-facing wording is checked by a script that
    // has never seen it. #288 did exactly that and a correct rollout exited
    // 70 with rollback instructions (issue #290). The wording below is one
    // this script has no knowledge of; the separate machine identity attests the revision.
    const archive = makeReleaseTarball(work, B, {
      cliVersionOverride: `kaoiro runner (build ${B.slice(0, 7)}, dev)`,
    });

    const result = runUpdate(["--tarball", archive], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });

    expect(result.status).toBe(0);
  });

  it("pre-#288 の bare な revision 表記も受け入れる", () => {
    // A downgrade lands an artifact whose --version predates the label.
    const archive = makeReleaseTarball(work, B, { cliVersionOverride: B, legacyCli: true });

    const result = runUpdate(["--tarball", archive], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });

    expect(result.status).toBe(0);
  });

  it("同じ表記でも attest された revision が別なら失敗する", () => {
    // The negative control for the tolerance above: same shape, same field
    // positions, one wrong hash. Tolerating the WORDING must not tolerate
    // the identity.
    const other = revisionOf("something-else");
    const archive = makeReleaseTarball(work, B, {
      cliVersionOverride: `v2026.9.0 / unknown / ${other.slice(0, 7)}`,
      cliBuildInfoOverride: { revision: other },
    });

    const result = runUpdate(["--tarball", archive], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });

    expect(result.status).toBe(70);
    expect(result.stderr).toContain("did NOT reach a good state");
  });

  it("machine identity の revision が unknown なら拒否する", () => {
    // The human label cannot compensate for missing machine provenance.
    const archive = makeReleaseTarball(work, B, {
      cliVersionOverride: "kaoiro dev runner v2026.9.0",
      cliBuildInfoOverride: { revision: "unknown" },
    });

    const result = runUpdate(["--tarball", archive], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });

    expect(result.status).toBe(70);
    expect(result.stderr).toContain("did NOT reach a good state");
  });

  describe("prune snapshot", () => {
    const X = "a".repeat(40), Y = "b".repeat(40), Z = "c".repeat(40);
    const releases = () => join(root, "releases");
    const log = () => join(dir, "removals");
    const removals = () => readFileSync(log(), "utf8").trimEnd()
      .split("\n").filter(Boolean);
    const removal = (id: string) => `locked 3 -rf -- ${releases()}/${id}`;
    const run = (onStart = ":", keep = 1, node = process.execPath) =>
      runUpdate(["--tarball", makeReleaseTarball(work, B),
        "--keep", String(keep)], {
        PATH: bin + ":" + process.env.PATH, KAOIRO_NODE: node,
        KAOIRO_SYSTEMCTL: systemctlStub({
          execStart: goodExecStart(), onStart,
        }),
      });

    beforeEach(() => {
      for (const id of [X, Y, Z]) mkdirSync(join(releases(), id));
      writeFileSync(log(), "");
      writeStub("rm", `
case "$*" in
  *"${releases()}/"*)
    held=unlocked
    [ ! -d "${root}/.lock.links" ] || held=locked
    echo "$held $# $*" >> "${log()}"
    if [ -f "${dir}/fail" ] && [ "$3" = "${releases()}/${Y}" ]; then exit 9; fi
    ;;
esac
exec /bin/rm "$@"`);
    });

    const stopped = (result: ReturnType<typeof runScript>) => {
      expect(result.status, result.stderr).toBe(75);
      expect(result.stdout).toBe("");
      expect(result.stderr).not.toMatch(/--rollback|is running release/);
      expect(existsSync(join(root, ".lock.update"))).toBe(false);
      expect(existsSync(join(root, ".lock.links"))).toBe(false);
    };

    it.each([
      ["empty failure", "", 9], ["prefix failure", X, 9],
      ["complete failure", X + "\nEND", 9], ["truncated", X, 0],
      ["bad alphabet", X + "\n" + "G".repeat(40) + "\nEND", 0],
      ["bad ID", X + "\nbad\nEND", 0], ["empty ID", X + "\n\nEND", 0],
      ["leading empty", "\n" + X + "\nEND", 0],
    ] as const)("checks the entire inventory: %s", (_, text, status) => {
      const called = join(dir, "called");
      const node = writeStub("inventory", `
if [ "$1" = - ] && [ "$2" = "${root}" ]; then
  touch "${called}"
  printf '%s\\n' '${text}'
  exit ${status}
fi
exec "${process.execPath}" "$@"`);
      const result = run(":", 1, node);
      expect(existsSync(called)).toBe(true);
      stopped(result);
      expect(result.stderr).toContain("no release removed");
      expect(removals()).toEqual([]);
      expect(readlinkSync(join(root, "current"))).toBe("releases/" + B);
      expect(readdirSync(releases()).sort()).toEqual([A, B, X, Y, Z].sort());
    });

    it.each(["changed", "malformed", "unreadable", "dangling", "file", "link",
      "missing current", "wrong prefix", "metadata", "listing"])(
      "discards the snapshot on %s", kind => {
        const target = join(root, "previous");
        const old = join(releases(), A);
        const hooks: Record<string, string> = {
          malformed: `ln -sfn 'releases/${A}\n' "${target}"`,
          unreadable: `unlink "${target}"; mkdir "${target}"`,
          dangling: `ln -sfn releases/unknown "${target}"`,
          file: `mv "${old}" "${dir}/saved"; touch "${old}"`,
          link: `mv "${old}" "${dir}/saved"; ln -s "${dir}/saved" "${old}"`,
          "wrong prefix": `ln -sfn xxxxxxxx/${A} "${target}"`,
        };
        const hook = hooks[kind] ?? ":";
        // Fail only after identity has passed, at the inventory entry.
        const node = writeStub("reader", `
if [ "$1" = - ]; then
  ${kind === "changed" ? `ln -sfn releases/${A} "${root}/current"` : ":"}
  ${kind === "missing current" ? `unlink "${root}/current"` : ":"}
  ${["listing", "metadata"].includes(kind)
    ? `exec "${process.execPath}" -r "${dir}/fail.cjs" "$@"` : ":"}
fi
exec "${process.execPath}" "$@"`);
        writeFileSync(join(dir, "fail.cjs"), `
const fs = require("node:fs"), real = fs.lstatSync;
if ("${kind}" === "listing") {
  fs.readdirSync = () => { throw Error("inert-fs-error"); };
} else {
  fs.lstatSync = (file, ...args) => {
    if (file === "${releases()}/${Z}") throw Error("inert-fs-error");
    return real(file, ...args);
  };
}`);
        const result = run(hook, 1, node);
        stopped(result);
        expect(result.stderr).toContain("no release removed");
        expect(result.stderr).not.toContain("inert-fs-error");
        if (kind === "changed") {
          expect(result.stderr).toContain(
            `current is releases/${A}; expected releases/${B}`,
          );
        }
        expect(removals()).toEqual([]);
        for (const id of [X, Y, Z]) {
          expect(existsSync(join(releases(), id))).toBe(true);
        }
      },
    );

    // Set final ranks after install, including the two protected releases.
    const times = (ids: string[], seconds: number[]) =>
      `"${process.execPath}" -e 'const fs=require("node:fs");
      process.argv.slice(1).forEach((id,i) =>
        fs.utimesSync("${releases()}/"+id, 1, [${seconds.join(",")}][i]))' ` +
        ids.join(" ");

    it("preserves filename boundaries and counts only real directories", () => {
      const names = [`other\n${X}`, X + "\n", X + "x", X + ".bak",
        "D".repeat(40), "a * ?", "-a", "[abc]", "a b",
      ].map(n => Buffer.from(n));
      names.push(Buffer.from([0xff, 0x20, 0x61]));
      for (const name of names) {
        const path = Buffer.concat([Buffer.from(releases() + "/"), name]);
        mkdirSync(path);
        utimesSync(path, 1, 35);
      }
      const result = run(times([B, A, X, Y, Z], [60, 50, 40, 30, 20]), 3);
      expect(result.status, result.stderr).toBe(0);
      expect(removals().some(line => line.endsWith("/" + X))).toBe(false);
      expect(removals()).toEqual([removal(Y), removal(Z)]);
      const remaining = readdirSync(releases(), { encoding: "buffer" });
      expect(remaining.sort(Buffer.compare)).toEqual([...names,
        ...[A, B, X].map(n => Buffer.from(n))].sort(Buffer.compare));
      expect(readlinkSync(join(root, "current"))).toBe("releases/" + B);
      expect(readlinkSync(join(root, "previous"))).toBe("releases/" + A);
    });

    it("warns and skips unprotected files and symlinks", () => {
      const file = revisionOf("file"), link = revisionOf("link");
      writeFileSync(join(releases(), file), "keep");
      symlinkSync(X, join(releases(), link));
      const result = run(times([B, A, X, Y, Z], [60, 50, 40, 30, 20]), 3);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr.match(/skipping non-directory/g)).toHaveLength(2);
      expect(removals()).toEqual([removal(Y), removal(Z)]);
      expect(readlinkSync(join(releases(), link))).toBe(X);
      expect(readFileSync(join(releases(), file), "utf8")).toBe("keep");
    });

    it("protects both old ranks and breaks ties by ascending ID", () => {
      const result = run(times([B, A, X, Y, Z], [10, 20, 40, 40, 40]));
      expect(result.status, result.stderr).toBe(0);
      expect(removals()).toEqual([removal(Y), removal(Z)]);
      expect(readdirSync(releases()).sort()).toEqual([A, B, X].sort());
    });

    it("stops after the second removal fails with previous absent", () => {
      writeFileSync(join(dir, "fail"), "");
      const result = run(`unlink "${root}/previous"; ` +
        times([B, X, Y, Z, A], [60, 40, 30, 20, 10]));
      stopped(result);
      expect(removals()).toEqual([removal(X), removal(Y)]);
      expect(result.stderr).toContain(
        `removal failed for ${Y}; cleanup may be partial`,
      );
      expect(result.stderr).not.toContain("no release removed");
      expect(readdirSync(releases()).sort()).toEqual([A, B, Y, Z].sort());
      expect(readlinkSync(join(root, "current"))).toBe("releases/" + B);
    });
  });

  it("成功時に --keep まで prune し、current と previous は残す", () => {
    const old1 = revisionOf("old-1");
    const old2 = revisionOf("old-2");
    seedRelease(old1);
    seedRelease(old2);
    // Retention orders by install time, so the fixture states it explicitly
    // rather than relying on the order these directories happened to be
    // created in — which is what an earlier version of this test did, and it
    // passed or failed depending on how `ls -t` broke a tie.
    const now = Date.now() / 1000;
    utimesSync(join(root, "releases", old2), now - 40, now - 40);
    utimesSync(join(root, "releases", old1), now - 30, now - 30);
    utimesSync(join(root, "releases", A), now - 20, now - 20);
    const archive = makeReleaseTarball(work, B);

    const result = runUpdate(["--tarball", archive, "--keep", "1"], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });

    expect(result.status).toBe(0);
    const remaining = readdirSync(join(root, "releases"));
    // `current` (B) and `previous` (A) survive --keep 1 unconditionally: the
    // runner resolves the codex wrapper lazily, so a release still reachable
    // as current is loaded from long after startup, and previous is the only
    // way back.
    expect(remaining).toContain(B);
    expect(remaining).toContain(A);
    expect(remaining).not.toContain(old1);
    expect(remaining).not.toContain(old2);
  });

  it(".lock.links (issue #243) が保持されていれば prune を止め、活性化済みの current はそのまま残す", () => {
    // The prune snapshot-and-delete below takes the SAME .lock.links
    // kaoiro-runner-switch.sh takes around its own current/previous swap.
    // `onStart` fires after stop/switch/start have all already succeeded --
    // simulating an external switch or install grabbing the lock in the
    // instant this run turns from activating a release to pruning old
    // ones, which is exactly the window issue #243 closes. update.sh's own
    // NESTED install call (earlier in this same run) never contends here:
    // it acquires and releases this same lock around its own narrow
    // window, and that call has long since returned by the time `start`
    // runs.
    const old1 = revisionOf("locked-prune-old");
    seedRelease(old1);
    const archive = makeReleaseTarball(work, B);

    const result = runUpdate(["--tarball", archive, "--keep", "1"], {
      KAOIRO_SYSTEMCTL: systemctlStub({
        execStart: goodExecStart(),
        onStart: `mkdir ${JSON.stringify(join(root, ".lock.links"))}`,
      }),
    });

    expect(result.status).toBe(75);
    expect(result.stderr).toContain("another run holds");
    // The activation itself is NOT undone -- stop/switch/start already
    // completed before the lock contention was ever hit, so the host is
    // correctly running the release this update requested.
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${B}`);
    expect(readlinkSync(join(root, "previous"))).toBe(`releases/${A}`);
    // Pruning did not run at all: old1 survives even though --keep 1 would
    // otherwise have removed it.
    expect(readdirSync(join(root, "releases"))).toContain(old1);
  });

  it.each(["invalid", "directory", "dangling", "exporter"])("ignores a legacy %s descriptor throughout an ordinary worker", kind => {
    const descriptor = join(root, "release-authority.json");
    const marker = join(root, "exporter-called");
    if (kind === "directory") mkdirSync(descriptor);
    else if (kind === "dangling") symlinkSync(join(root, "missing-legacy"), descriptor);
    else if (kind === "invalid") writeFileSync(descriptor, "not JSON");
    else {
      // Parent 0o755 and node_major 22 match the shape measured against the
      // retired reader in issue #757.
      chmodSync(root, 0o755);
      const exporter = join(root, "legacy-exporter.mjs");
      writeFileSync(exporter, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'called'); process.exit(1);`);
      writeFileSync(descriptor, JSON.stringify({
        schema: 1, install_root: realpathSync(root), transport: "local", recording_hostname: hostname(),
        root: realpathSync(root), tool_sha256: "a".repeat(64), exporter_path: exporter,
        node_path: realpathSync(process.execPath), node_major: 22,
      }), { mode: 0o600 });
    }
    const history = join(root, "production-attempts");
    mkdirSync(history);
    writeFileSync(join(history, "attempt.json"), "unfinished legacy bytes");
    mkdirSync(join(history, ".lock.server"));
    const result = runUpdate(["--tarball", makeReleaseTarball(work, B)], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("enrollment is retired; legacy release descriptor ignored");
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${B}`);
    expect(readlinkSync(join(root, "previous"))).toBe(`releases/${A}`);
    expect(readFileSync(join(history, "attempt.json"), "utf8")).toBe("unfinished legacy bytes");
    expect(existsSync(join(history, ".lock.server"))).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it("retired runner flags fail before queue, stop or link changes", () => {
    const archive = makeReleaseTarball(work, B);
    const flags = ["--release-repo", "--release-authority", "--release-attempt", "--release-plan-sha256", "--skip-release-reconciliation", "--skip-reason", "--expected-authority-sha256", "--release-target", "--release-alias", "--release-invocation", "--release-proof-sha256", "--codex-home", "--codex-backup-dir", "--restore-codex-backup", "--resume-codex-transaction", "--recover-codex-transaction", "--codex-transaction"];
    const log = join(dir, "retired-flag-queue"), descriptor = join(root, "release-authority.json");
    for (const present of [false, true]) {
      if (present) writeFileSync(descriptor, "not JSON");
      for (const entry of ["update", "switch", "bootstrap"]) for (const flag of flags) {
        const script = fileURLToPath(new URL(`../deploy/kaoiro-runner-${entry}.sh`, import.meta.url));
        const args = [flag, "retired", "--install-dir", root];
        if (entry === "update") args.push("--tarball", archive, "--detach");
        const result = runScript(script, args, {
          KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
          KAOIRO_SYSTEMD_RUN: recordingSystemdRun(log),
        });
        expect(result.status, result.stderr).toBe(64);
        expect(result.stderr).toContain(entry === "update" ? `unknown argument: ${flag}` : `unknown option: ${flag}`);
        expect(result.stderr).not.toContain("ENQUEUED");
        expect(existsSync(log)).toBe(false);
        expect(readCalls()).toEqual([]);
        expect(readlinkSync(join(root, "current"))).toBe(`releases/${A}`);
      }
    }
  });

  // Titled for what it measures: argument validation, which happens long
  // before any pruning. The "current / previous survive an aggressive
  // --keep" property is pinned by the --keep 1 case above.
  it("--keep 0 は引数エラーとして拒否する", () => {
    const archive = makeReleaseTarball(work, B);

    const result = runUpdate(["--tarball", archive, "--keep", "0"], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });

    expect(result.status).toBe(64);
    expect(result.stderr).toContain("--keep must be at least 1");
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${A}`);
  });

  it("option に見える値は下流の parser へ渡す前に弾く", () => {
    const result = runUpdate(["--tarball", "-rf"], {
      KAOIRO_SYSTEMCTL: systemctlStub({ execStart: goodExecStart() }),
    });

    expect(result.status).toBe(64);
    expect(result.stderr).toContain("must not begin with '-'");
  });
});

describe("full machine revision attestation", () => {
  const commonScript = fileURLToPath(new URL("../deploy/kaoiro-runner-common.sh", import.meta.url));
  const revision = "0123456789abcdef0123456789abcdef01234567";
  const info = { revision, dirty: false, built_at: "unknown", version: "2026.10.09.1", channel: "dev", branch: "develop" };
  const attests = (reported: unknown, expected = revision): boolean => spawnSync("sh", [
    "-c", 'deploy_dir=$(dirname "$1"); . "$1"; kaoiro_identity_attests_revision "$2" "$3"',
    "sh", commonScript, typeof reported === "string" ? reported : JSON.stringify(reported), expected,
  ], { encoding: "utf8" }).status === 0;

  it("compares the complete machine revision", () => {
    expect(attests(info)).toBe(true);
    expect(attests({ ...info, revision: "0123456" + "f".repeat(33) })).toBe(false);
  });
  it("does not use a hash embedded in a branch or human label", () => {
    expect(attests({ ...info, branch: revision, revision: "f".repeat(40) })).toBe(false);
    expect(attests(`v2026.10.09.1 / ${revision} / 0123456`)).toBe(false);
    expect(attests("")).toBe(false);
  });
  it("rejects dirty, invalid and partial machine records", () => {
    expect(attests({ ...info, dirty: true })).toBe(false);
    expect(attests({ ...info, version: "2026.02.30.1" })).toBe(false);
    expect(attests({ ...info, branch: undefined })).toBe(false);
    expect(attests({ ...info, built_at: "2026-99-99T00:00:00.000Z" })).toBe(false);
  });
});
