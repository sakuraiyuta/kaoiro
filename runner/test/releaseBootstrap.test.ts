import "../../scripts/test/fixtures/test-isolation.mjs";
// runner/deploy/kaoiro-runner-bootstrap.sh (issue #314): single entry point
// for a fresh host's first-time runner install — wizard -> install ->
// switch -> service unit -> enable/start.
//
// The wizard itself is NOT faked. It needs a real TTY (setup-cli.ts's own
// contract) and this suite runs with stdin piped, so invoking the REAL
// kaoiro-runner-setup.sh naturally exits 78 ("needs an interactive
// terminal" once built, or "wizard not built" before `pnpm build` has run —
// either way, a real, honest config-error) instead of standing in for it
// with a fake. That is exactly the failure shape this file pins for the
// "wizard would run" cases; the "config already exists" cases never reach
// it at all, which this file also pins by asserting a clean exit.
//
// HOME IS ALWAYS AN ISOLATED TEMP DIR, NEVER THE REAL ONE. Every scenario
// writes a systemd unit / launchd plist under `$HOME`; without an override
// that would land in the CI/dev user's real `~/.config` or
// `~/Library/LaunchAgents`.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConfigDir } from "../src/setup.js";
import { engineArtifact } from "../src/engines.js";
import { makeReleaseTarball, revisionOf, runScript } from "./releaseFixture.js";

const bootstrapScript = fileURLToPath(
  new URL("../deploy/kaoiro-runner-bootstrap.sh", import.meta.url),
);
const commonScript = fileURLToPath(
  new URL("../deploy/kaoiro-runner-common.sh", import.meta.url),
);

const TOKEN = "kaoiro-secret-token-do-not-print-9f3a";

/** Runs `kaoiro_config_dir` (kaoiro-runner-common.sh) in isolation, the same
 *  way any deploy/*.sh sourcing the file would call it. Every override key
 *  defaults to `undefined` (removed) so a case only reflects what it states,
 *  never an ambient value the host or CI runner happens to carry. */
const configDirViaShell = (
  env: Record<string, string | undefined>,
) =>
  runScript("sh", ["-c", `. ${JSON.stringify(commonScript)}; kaoiro_config_dir`], {
    HOME: undefined,
    XDG_CONFIG_HOME: undefined,
    KAOIRO_RUNNER_DIR: undefined,
    KAOIRO_UNAME: undefined,
    ...env,
  }, "kaoiro_config_dir");

describe("kaoiro-runner-bootstrap.sh (issue #314)", () => {
  let dir: string;
  let home: string;
  let root: string;
  let configDir: string;
  let work: string;
  let bin: string;
  let calls: string;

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

  /** `is-active --quiet <service>` reports active (exit 0) only for
   *  `options.activeService`, else inactive (exit 3, matching real
   *  systemctl's own code for that case) — the one fact apply_systemd
   *  reads before deciding whether a unit-file change needs a "restart it
   *  yourself" notice. Every invocation is logged. */
  const systemctlStub = (options: { activeService?: string } = {}): string =>
    writeStub(
      "systemctl-stub",
      [
        `printf '%s\\n' "$*" >> ${JSON.stringify(calls)}`,
        `case "$*" in`,
        `  "--user is-active --quiet ${options.activeService ?? "__no_service_is_active__"}") exit 0 ;;`,
        `  *"is-active --quiet"*) exit 3 ;;`,
        `esac`,
        `exit 0`,
      ].join("\n"),
    );

  /** `print gui/<uid>/com.kaoiro.runner` reports loaded (exit 0) when
   *  `loaded` is true, else not-loaded (exit 1, matching real launchctl). */
  const launchctlStub = (options: { loaded?: boolean } = {}): string =>
    writeStub(
      "launchctl-stub",
      [
        `printf '%s\\n' "$*" >> ${JSON.stringify(calls)}`,
        `case "$*" in`,
        `  *"print gui/"*) exit ${options.loaded === true ? 0 : 1} ;;`,
        `esac`,
        `exit 0`,
      ].join("\n"),
    );

  const writeConfig = (capabilities?: string[]): void => {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, "runner.config.json"),
      JSON.stringify({ host_id: "h1", server_url: "wss://example.invalid/runner",
        cwd_allowlist: [dir], ...(capabilities === undefined ? {} : { capabilities }) }),
    );
    writeFileSync(join(configDir, "runner.env"), `KAOIRO_RUNNER_TOKEN=${TOKEN}\n`);
    chmodSync(join(configDir, "runner.env"), 0o600);
  };

  const bootstrap = (
    args: string[],
    env: Record<string, string | undefined> = {},
    installDir: string = root,
  ) => {
    const merged: Record<string, string | undefined> = {
      HOME: home,
      KAOIRO_RUNNER_DIR: configDir,
      KAOIRO_RUNNER_ENV: join(configDir, "runner.env"),
      KAOIRO_UNAME: "Linux",
      ...env,
    };
    // Only fills in the default stub when the CALLER did not mention this
    // key at all. systemctlStub() writes a file as a side effect, so
    // computing it unconditionally here (even to a value `...env` then
    // discards) would overwrite whatever stub an explicit
    // `KAOIRO_SYSTEMCTL: systemctlStub({...})` in `env` had just written,
    // since object-literal properties are all evaluated before the spread
    // reassigns the key — the LAST write to the shared file path wins, not
    // the one the env override intended.
    if (!("KAOIRO_SYSTEMCTL" in env)) {
      merged.KAOIRO_SYSTEMCTL = systemctlStub();
    }
    return runScript(bootstrapScript, ["--install-dir", installDir, ...args], merged);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kaoiro-runner-bootstrap-"));
    home = join(dir, "home");
    root = join(dir, "install-root");
    configDir = join(dir, "config");
    work = join(dir, "work");
    bin = join(dir, "bin");
    calls = join(dir, "service-calls");
    mkdirSync(home, { recursive: true });
    mkdirSync(work, { recursive: true });
    mkdirSync(bin, { recursive: true });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("bounds a deploy script even while its child holds stdio open", async () => {
    const request = join(dir, "ping");
    const reply = join(dir, "pong");
    const grandchild = `
      const fs = require("node:fs");
      setTimeout(() => process.exit(0), 80_000);
      setInterval(() => {
        if (fs.existsSync(process.argv[1])) {
          fs.writeFileSync(process.argv[2], "alive");
          process.exit(0);
        }
      }, 20);
    `;
    const parent = `
      require("node:child_process").spawn(process.execPath,
        ["-e", ...process.argv.slice(1)], { stdio: "inherit" });
      process.on("SIGTERM", () => {});
    `;
    expect(() => runScript(process.execPath,
      ["-e", parent, grandchild, request, reply], {}, "inherited stdio", 1_000))
      .toThrow("Timed out running inherited stdio after 1000 ms");
    writeFileSync(request, "");
    await vi.waitFor(() => expect(existsSync(reply)).toBe(true),
      { timeout: 10_000 });
  }, 90_000);

  describe("順序と正常系(config 既存 = wizard スキップ)", () => {
    it("refuses a candidate without an engines script before switching", () => {
      writeConfig();
      const revision = revisionOf("bootstrap-no-engines");
      const missing = "deploy/kaoiro-runner-engines.sh";
      const archive = makeReleaseTarball(work, revision, {
        omit: [missing], dropManifestEntries: [missing],
      });
      const result = bootstrap([archive]);
      expect(result.status).toBe(78);
      expect(result.stderr).toContain("candidate engines script missing");
      expect(existsSync(join(root, "current"))).toBe(false);
    });

    it.each([true, false])("acquires before switch (valid=%s)", async (valid) => {
      writeConfig(["claude-code"]);
      const packageRoot = join(dir, "package-source");
      mkdirSync(join(packageRoot, "package"), { recursive: true });
      writeFileSync(join(packageRoot, "package", "claude"), "engine");
      const tgz = join(dir, "engine.tgz");
      expect(spawnSync("tar", ["-czf", tgz, "-C", packageRoot, "package"]).status).toBe(0);
      const integrity = `sha512-${createHash("sha512").update(readFileSync(tgz)).digest("base64")}`;
      const artifact = engineArtifact("claude-code")!;
      const portFile = join(dir, "port");
      const helperWaitMs = 30_000;
      const server = spawn(process.execPath, ["-e", `
        const http = require('node:http'), fs = require('node:fs');
        const server = http.createServer((req, res) => res.end(fs.readFileSync(process.argv[1])));
        server.listen(0, '127.0.0.1', () => {
          const portFile = process.argv[2];
          const pending = portFile + '.tmp';
          fs.writeFileSync(pending, String(server.address().port));
          fs.renameSync(pending, portFile);
        });
      `, tgz, portFile], { stdio: "ignore" });
      let launchError: Error | undefined;
      server.once("error", error => { launchError = error; });
      const ended = () =>
        server.exitCode !== null || server.signalCode !== null;
      let bodyFailure: { error: unknown } | undefined;
      try {
        await vi.waitFor(() => {
          expect(launchError !== undefined || ended() || existsSync(portFile),
            "Registry helper did not publish its port")
            .toBe(true);
        }, { interval: 20, timeout: helperWaitMs });
        if (launchError) throw launchError;
        if (ended() && !existsSync(portFile)) {
          throw new Error("Registry helper exited before publishing its port: " +
            (server.exitCode ?? server.signalCode));
        }
        const portText = readFileSync(portFile, "utf8");
        expect(portText, "Registry helper published an invalid port")
          .toMatch(/^[0-9]{1,5}$/);
        const port = Number(portText);
        expect(port).toBeGreaterThanOrEqual(1);
        expect(port).toBeLessThanOrEqual(65_535);
        const registry = `http://127.0.0.1:${port}`;
        const entry = `
if (process.argv[2] === "engines") {
  const fs = await import("node:fs");
  const path = await import("node:path");
  if (fs.existsSync(path.join(process.argv[5], "current"))) throw new Error("switched before acquisition");
  const table = await import(${JSON.stringify(pathToFileURL(fileURLToPath(new URL("../../wrapper/agent-common/dist/index.js", import.meta.url))).href)});
  const row = table.ENGINE_ARTIFACTS.find(x => x.name === ${JSON.stringify(artifact.name)});
  row.integrity = ${JSON.stringify(valid ? integrity : "sha512-invalid")};
  const module = await import(${JSON.stringify(pathToFileURL(fileURLToPath(new URL("../dist/engine_install.js", import.meta.url))).href)});
  await module.installEngines(process.argv[5], process.env.KAOIRO_RUNNER_CONFIG, ${JSON.stringify(registry)});
  process.exit(0);
}
globalThis.__kaoiroStubEntry = true;
await import("./cli.js");
`;
        const revision = revisionOf(`bootstrap-acquire-${valid}`);
        const archive = makeReleaseTarball(work, revision, { extraFiles: { "dist/kaoiro.js": entry } });
        const result = bootstrap([archive]);
        if (valid) {
          expect(result.status, result.stderr).toBe(0);
          expect(readlinkSync(join(root, "current"))).toBe(`releases/${revision}`);
          const stored = `${artifact.name.split("/")[1]}@${artifact.version}`;
          expect(readFileSync(join(root, "engines", stored, "claude"), "utf8")).toBe("engine");
        } else {
          expect(result.status).not.toBe(0);
          expect(result.stderr).toContain("Engine integrity mismatch");
          expect(existsSync(join(root, "current"))).toBe(false);
        }
      } catch (error) {
        bodyFailure = { error };
        throw error;
      } finally {
        try {
          await stopHelper();
        } catch (cleanup) {
          if (!bodyFailure) throw cleanup;
          throw new AggregateError([bodyFailure.error, cleanup],
            `Bootstrap failed: ${bodyFailure.error}; cleanup: ${cleanup}`);
        }
      }

      async function stopHelper() {
        if (server.pid === undefined || ended()) return;
        server.kill("SIGTERM");
        try {
          await vi.waitFor(() => {
            expect(ended(), "Registry helper did not exit after SIGTERM")
              .toBe(true);
          }, { interval: 20, timeout: helperWaitMs });
        } catch (timeout) {
          server.kill("SIGKILL");
          await vi.waitFor(() => {
            expect(ended(), "Registry helper did not exit after SIGKILL (10s)")
              .toBe(true);
          }, { interval: 20, timeout: 10_000 });
          throw timeout;
        }
      }
    }, 150_000);

    it("install → switch → unit 配置 → enable --now まで一気通貫で完了する", () => {
      writeConfig();
      const revision = revisionOf("bootstrap-happy");
      const archive = makeReleaseTarball(work, revision);

      const result = bootstrap([archive]);

      expect(result.status).toBe(0);
      // "running the setup wizard" is the exact phrase printed only when
      // it is actually INVOKED — the skip branch's own message legitimately
      // mentions "wizard" too (explaining why it was skipped), so a bare
      // substring check on the word itself would not distinguish the two.
      expect(result.stderr).toContain("skipping the setup wizard");
      expect(result.stderr).not.toContain("running the setup wizard");
      expect(readlinkSync(join(root, "current"))).toBe(`releases/${revision}`);
      const calledLines = readCalls();
      expect(calledLines.some((l) => l.startsWith("--user daemon-reload"))).toBe(true);
      expect(
        calledLines.some((l) => l.startsWith("--user enable --now kaoiro-runner")),
      ).toBe(true);
    });

    it("$HOME/.config/systemd/user/kaoiro-runner.service を書き、@@DEPLOY_DIR@@ を current/deploy へ解決する", () => {
      writeConfig();
      const revision = revisionOf("bootstrap-unit-content");
      const archive = makeReleaseTarball(work, revision);

      const result = bootstrap([archive]);

      expect(result.status).toBe(0);
      const unitPath = join(home, ".config", "systemd", "user", "kaoiro-runner.service");
      expect(existsSync(unitPath)).toBe(true);
      const content = readFileSync(unitPath, "utf8");
      expect(content).toContain(`ExecStart="${root}/current/deploy/kaoiro-runner-launch.sh"`);
      expect(content).not.toContain("@@DEPLOY_DIR@@");
      // issue #1571: one OOM kill in the unit must not stop every wrapper.
      const service = content.split(/^(?=\[)/m).find((s) => s.startsWith("[Service]"));
      expect(service).toMatch(/^OOMPolicy=continue$/m);
    });
  });

  describe("wizard の呼び出し(config 不在 / --reconfigure)", () => {
    it("config が無ければ wizard を呼ぼうとし、TTY 無しの現実的な失敗を素通しする", () => {
      // configDir left empty: run_wizard=yes, and the REAL setup.sh (no
      // stub) is what runs. It exits 78 on its own — either "not built" or
      // "needs a TTY" — never a fake standing in for that judgement.
      const revision = revisionOf("bootstrap-no-config");
      const archive = makeReleaseTarball(work, revision);

      const result = bootstrap([archive]);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/wizard not built|needs an interactive terminal/);
      // Nothing after the wizard ran: no release installed, no unit touched.
      expect(existsSync(join(root, "current"))).toBe(false);
      expect(readCalls()).toEqual([]);
    });

    it("--reconfigure は既存 config を wizard 呼び出し前にタイムスタンプ付きで退避する", () => {
      writeConfig();
      const before = readFileSync(join(configDir, "runner.env"), "utf8");
      const revision = revisionOf("bootstrap-reconfigure");
      const archive = makeReleaseTarball(work, revision);

      const result = bootstrap([archive, "--reconfigure"]);

      // The wizard still hits the same real, TTY-less failure — this test
      // is about what happens BEFORE that point.
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("backing up");
      const backups = execFileSync("sh", [
        "-c",
        `ls ${JSON.stringify(configDir)}/runner.env.bak-* 2>/dev/null || true`,
      ])
        .toString()
        .trim()
        .split("\n")
        .filter((l) => l !== "");
      expect(backups.length).toBe(1);
      const backupPath = backups[0];
      if (backupPath === undefined) throw new Error("unreachable: length checked above");
      expect(readFileSync(backupPath, "utf8")).toBe(before);
      // The ORIGINAL is untouched by the backup step itself.
      expect(readFileSync(join(configDir, "runner.env"), "utf8")).toBe(before);
    });
  });

  it.each(["invalid", "directory", "dangling", "exporter"])("ignores a retired %s descriptor during bootstrap dry-run", (kind) => {
    mkdirSync(root, { recursive: true });
    const descriptor = join(root, "release-authority.json");
    const marker = join(root, "exporter-called");
    if (kind === "invalid") writeFileSync(descriptor, "not JSON");
    else if (kind === "directory") mkdirSync(descriptor);
    else if (kind === "dangling") symlinkSync(join(root, "missing-descriptor"), descriptor);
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
    const archive = makeReleaseTarball(work, revisionOf("legacy-bootstrap"));
    const result = bootstrap([archive, "--dry-run"]);
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("enrollment is retired; legacy release descriptor ignored");
    expect(existsSync(join(root, "current"))).toBe(false);
    expect(readCalls()).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  });

  it.each(["missing", "fails"])("bootstrap does not invoke a %s probe", (kind) => {
    const node = join(bin, "metadata-denied-node");
    const marker = join(bin, "probe-called");
    if (kind === "fails") {
      writeFileSync(node, `#!/bin/sh\nprintf called > '${marker}'\nexit 1\n`);
      chmodSync(node, 0o755);
    }
    const archive = makeReleaseTarball(work, revisionOf("metadata-failure"));
    const result = bootstrap([archive, "--dry-run"], { KAOIRO_NODE: node });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("enrollment is retired; legacy release descriptor ignored");
    expect(existsSync(marker)).toBe(false);
    expect(readCalls()).toEqual([]);
  });

  it.each(["runner.env", "runner.config.json"])(
    "skips the wizard for a dangling %s and refuses backup", file => {
      mkdirSync(configDir);
      symlinkSync("absent", join(configDir, file));
      const plan = bootstrap(["unused", "--dry-run"]);
      expect(plan.status).toBe(0);
      expect(plan.stderr).toContain("would SKIP the setup wizard");
      const result = bootstrap(["unused", "--reconfigure"]);
      expect(result.status).toBe(70);
      expect(result.stderr).toContain("cannot back up");
      expect(result.stderr).not.toContain("running the setup wizard");
      expect(existsSync(root)).toBe(false);
    },
  );

  describe.each(["Linux", "Darwin"])("%s placement", os => {
    const live = () => join(home, os === "Linux"
      ? ".config/systemd/user/kaoiro-runner.service"
      : "Library/LaunchAgents/com.kaoiro.runner.plist");
    const env = () => ({
      PATH: bin + ":" + process.env.PATH, KAOIRO_UNAME: os,
      KAOIRO_LAUNCHCTL: launchctlStub({ loaded: true }),
    });
    const problems = ["deploy", "blank deploy", "partial", "empty", "compare",
      "broken", ...(os === "Darwin" ? ["home", "blank home"] : [])];
    describe.each(["preview", "apply"])("%s", mode => {
      it.each(problems)("refuses %s failure before placement", kind => {
        writeConfig();
        const path = live(), folder = join(path, "..");
        mkdirSync(folder, { recursive: true });
        const fresh = mode === "preview" && kind === "deploy";
        if (kind === "broken") symlinkSync("missing", path);
        else if (!fresh) writeFileSync(path, "original");
        const marker = join(dir, "fault");
        const value = kind.endsWith("home") ? home : root + "/current/deploy";
        const fail = `echo reached > "${marker}"; echo partial; exit 2`;
        if (kind === "compare") writeStub("cmp", fail);
        else if (kind !== "broken") writeStub("sed", `
if [ "$1" = -e ] && [ "$#" -eq 2 ]; then
  IFS= read -r value
  if [ "$value" = "${value}" ] &&
     [ "${kind}" != partial ] && [ "${kind}" != empty ]; then
    ${kind.startsWith("blank") ? `touch "${marker}"; exit 0` : fail}
  fi
  echo "$value"
elif [ "${kind}" = empty ]; then
  touch "${marker}"
elif [ "${kind}" = partial ]; then
  ${fail}
else
  echo rendered
fi`);
        const args = mode === "preview" ? ["unused", "--dry-run"]
          : [makeReleaseTarball(work, revisionOf("fault"))];
        const result = bootstrap(args, env());
        expect(result.status, result.stderr).toBe(70);
        if (kind !== "broken") expect(existsSync(marker)).toBe(true);
        expect(result.stderr)
          .not.toMatch(/would write|up to date|done —|wrote /);
        expect(readCalls()).toEqual([]);
        if (kind === "broken") expect(readlinkSync(path)).toBe("missing");
        else if (!fresh) expect(readFileSync(path, "utf8")).toBe("original");
        expect(readdirSync(folder)).toEqual(fresh ? [] : [basename(path)]);
        expect(existsSync(join(root, "current"))).toBe(mode === "apply");
      });
    });

    it("compares exact bytes on missing, equal and different files", () => {
      writeConfig();
      const archive = makeReleaseTarball(work, revisionOf("placement"));
      const preview = () => bootstrap([archive, "--dry-run"], env());
      expect(preview().stderr).toContain("would write");
      expect(existsSync(live())).toBe(false);
      const first = bootstrap([archive], env());
      expect(first.status, first.stderr).toBe(0);
      const bytes = readFileSync(live(), "utf8");
      expect(bytes.endsWith("\n")).toBe(true);
      expect(preview().stderr).toContain("up to date");
      expect(bootstrap([archive], env()).stderr).toContain("unchanged");
      writeFileSync(live(), bytes + "\n");
      expect(preview().stderr).toContain("would write");
      expect(readFileSync(live(), "utf8")).toBe(bytes + "\n");
      expect(bootstrap([archive], env()).status).toBe(0);
      expect(readFileSync(live(), "utf8")).toBe(bytes);
      expect(readCalls().filter(c => /restart|bootout|bootstrap/.test(c)))
        .toEqual([]);
      expect(readCalls().filter(c => c.includes("daemon-reload")))
        .toHaveLength(os === "Linux" ? 2 : 0);
    });

    it("withholds completion after a manager action fails", () => {
      writeConfig();
      const manager = writeStub("manager",
        'echo "$*" >> "' + calls + '"; [ "$2" = daemon-reload ] || exit 9');
      const archive = makeReleaseTarball(work, revisionOf("manager"));
      const result = bootstrap([archive],
        { ...env(), KAOIRO_SYSTEMCTL: manager, KAOIRO_LAUNCHCTL: manager });
      expect(result.status).toBe(9);
      expect(result.stderr).not.toContain("done —");
      expect(readCalls().at(-1))
        .toContain(os === "Linux" ? "enable" : "bootstrap");
    });
  });

  describe("--dry-run", () => {
    it("何も変更せず計画だけ表示し、config が無くても wizard を呼ばない", () => {
      // No writeConfig() — a fresh host. If dry-run invoked the real wizard
      // here it would exit 78 and this assertion on status would catch it.
      const revision = revisionOf("bootstrap-dry-run");
      const archive = makeReleaseTarball(work, revision);

      const result = bootstrap([archive, "--dry-run"]);

      expect(result.status).toBe(0);
      expect(result.stderr).toContain("DRY RUN");
      expect(result.stderr).toContain(archive);
      expect(existsSync(root)).toBe(false);
      expect(readCalls()).toEqual([]);
    });

    it("install root に改行を含む場合は render まで進まず exit 64 で拒否する(issue #314 round2 N-3)", () => {
      // Before N-3, this passed with exit 0 and a clean-looking plan: on a
      // fresh host (no unit/plist file yet) plan_systemd/plan_launchd's own
      // `[ -e "$_unit_path" ] && render_... | cmp` short-circuits past
      // render_systemd_unit's reject_newline, so --dry-run never reached the
      // check that a REAL run hits later, deep inside apply_systemd (exit
      // 70) — after the wizard, install and switch had already run. No
      // tarball needs to exist: --install-dir is rejected before the
      // tarball argument is ever inspected.
      const weirdRoot = join(dir, "install-root-with\nnewline");

      const result = bootstrap(["/nonexistent.tar.gz", "--dry-run"], {}, weirdRoot);

      expect(result.status).toBe(64);
      expect(result.stderr).toContain("must not contain a newline");
      expect(result.stderr).not.toContain("would write");
    });

    it("install root に \\ を含む場合も render まで進まず exit 64 で拒否する(issue #314 round2 N-3 追補)", () => {
      // クロエ's live measurement against GNU tar 1.35: `-C`'s argument goes
      // through tar's OWN backslash-escape table before
      // kaoiro-runner-install.sh's `tar xzf ... -C "$staging"` ever runs
      // (`\1` -> octal 0x01, `\n` -> a literal newline, `\\` fails
      // outright), while bsdtar (macOS) does not — so the SAME install
      // root would behave differently per OS. This rejects EVERY
      // backslash outright (not just the ones tar's table currently
      // recognises) rather than tracking that table; the $HOME-via-`\`
      // escape test above stays as-is, since $HOME never reaches tar.
      const weirdRoot = join(dir, "install-root-a\\1b");

      const result = bootstrap(["/nonexistent.tar.gz", "--dry-run"], {}, weirdRoot);

      expect(result.status).toBe(64);
      expect(result.stderr).toContain("must not contain a newline or backslash");
      expect(result.stderr).not.toContain("would write");
    });

    // Round-3 review must: the checks above only ever exercised an
    // EXPLICIT --install-dir. production.md's own instructions never pass
    // it, so the actual default path — root computed by
    // kaoiro_install_root() from KAOIRO_RUNNER_INSTALL_DIR / $HOME /
    // XDG_DATA_HOME — went completely unchecked before this round: a
    // newline in XDG_DATA_HOME produced a clean plan and exit 0 (measured
    // by クロエ). These bypass the `bootstrap()` helper (which always
    // passes --install-dir) and call runScript directly, so root is
    // resolved the DEFAULT way.
    it("--install-dir 省略時、既定 root の由来(XDG_DATA_HOME)の改行も拒否する(issue #314 round3 must)", () => {
      const weirdXdgData = join(dir, "xdg-data-with\nnewline");

      // KAOIRO_RUNNER_INSTALL_DIR: undefined — explicit, not just "not
      // mentioned": runScript merges onto process.env, so an ambient value
      // on the host/CI running this suite would win kaoiro_install_root's
      // FIRST branch and silently divert this test off the XDG_DATA_HOME
      // branch it exists to exercise. Same discipline as
      // configDirViaShell's env object above.
      const result = runScript(bootstrapScript, ["/nonexistent.tar.gz", "--dry-run"], {
        HOME: home,
        KAOIRO_RUNNER_DIR: configDir,
        KAOIRO_UNAME: "Linux",
        KAOIRO_RUNNER_INSTALL_DIR: undefined,
        XDG_DATA_HOME: weirdXdgData,
      });

      expect(result.status).toBe(64);
      expect(result.stderr)
        .toContain("install root must not contain a newline");
      expect(result.stderr).not.toContain("would write");
    });

    it("--install-dir 省略時、既定 root の由来(KAOIRO_RUNNER_INSTALL_DIR)の \\ も拒否する(issue #314 round3 must)", () => {
      const weirdInstallDir = join(dir, "install-dir-a\\1b");

      // XDG_DATA_HOME: undefined for the same reason as the sibling test
      // above — KAOIRO_RUNNER_INSTALL_DIR already wins regardless (it is
      // checked first), but nulling every override key this function reads
      // keeps the env fully self-documenting rather than relying on that.
      const result = runScript(bootstrapScript, ["/nonexistent.tar.gz", "--dry-run"], {
        HOME: home,
        KAOIRO_RUNNER_DIR: configDir,
        KAOIRO_UNAME: "Linux",
        KAOIRO_RUNNER_INSTALL_DIR: weirdInstallDir,
        XDG_DATA_HOME: undefined,
      });

      expect(result.status).toBe(64);
      expect(result.stderr).toContain("must not contain a newline or backslash");
      expect(result.stderr).not.toContain("would write");
    });

    it("--install-dir 省略時、KAOIRO_RUNNER_INSTALL_DIR が '-' で始まっても拒否する(issue #314 round3 S-2)", () => {
      // Round-3 S-2: the same origin-asymmetry class the round-3 "must"
      // fix closed for reject_tar_unsafe_root, a second time —
      // kaoiro_reject_option_like also used to sit in the --install-dir
      // case arm, so a root from KAOIRO_RUNNER_INSTALL_DIR never went
      // through it (measured by クロエ: --dry-run printed "would install
      // ... into -p/foo/releases/" and exited 0).
      const result = runScript(bootstrapScript, ["/nonexistent.tar.gz", "--dry-run"], {
        HOME: home,
        KAOIRO_RUNNER_DIR: configDir,
        KAOIRO_UNAME: "Linux",
        KAOIRO_RUNNER_INSTALL_DIR: "-p/foo",
        XDG_DATA_HOME: undefined,
      });

      expect(result.status).toBe(64);
      expect(result.stderr).toContain("must not begin with '-'");
      expect(result.stderr).not.toContain("would install");
    });

    it.each(["", "-x", "home\r"])("rejects invalid HOME %j", HOME => {
      const result = bootstrap(["unused", "--dry-run"], { HOME });
      expect(result.status, result.stderr).toBe(64);
      expect(result.stderr).toContain("HOME must");
      expect(result.stderr).not.toContain("would install");
    });

    it("$HOME に改行があっても --dry-run で exit 64 拒否する(issue #314 round2 N-3、自動テスト追加分)", () => {
      const weirdHome = join(dir, "home-with\nnewline");
      mkdirSync(weirdHome, { recursive: true });

      const result = runScript(
        bootstrapScript,
        ["--install-dir", root, "/nonexistent.tar.gz", "--dry-run"],
        { HOME: weirdHome, KAOIRO_RUNNER_DIR: configDir, KAOIRO_UNAME: "Linux" },
      );

      expect(result.status).toBe(64);
      expect(result.stderr).toContain("HOME must not contain a newline");
      expect(result.stderr).not.toContain("would write");
    });
  });

  describe("OS 分岐", () => {
    it("未知の OS は拒否し、何も変更しない", () => {
      writeConfig();
      const revision = revisionOf("bootstrap-unknown-os");
      const archive = makeReleaseTarball(work, revision);

      const result = bootstrap([archive], { KAOIRO_UNAME: "Plan9" });

      expect(result.status).toBe(78);
      expect(result.stderr).toContain("unsupported OS");
      expect(existsSync(join(root, "current"))).toBe(false);
    });

    it("Darwin は launchd 経路を通り、初回は bootstrap で読み込む", () => {
      writeConfig();
      const revision = revisionOf("bootstrap-darwin");
      const archive = makeReleaseTarball(work, revision);

      const result = bootstrap([archive], {
        KAOIRO_UNAME: "Darwin",
        KAOIRO_SYSTEMCTL: undefined,
        KAOIRO_LAUNCHCTL: launchctlStub({ loaded: false }),
      });

      expect(result.status).toBe(0);
      const plistPath = join(home, "Library", "LaunchAgents", "com.kaoiro.runner.plist");
      expect(existsSync(plistPath)).toBe(true);
      const content = readFileSync(plistPath, "utf8");
      expect(content).toContain(`${root}/current/deploy/kaoiro-runner-launch.sh`);
      expect(content).toContain(`${home}/Library/Logs/kaoiro/runner.log`);
      expect(readCalls().some((l) => l.startsWith("bootstrap gui/"))).toBe(true);
    });

    it("KAOIRO_UNAME=Darwin では os も config dir も揃って launchd 側へ振れる(食い違わない)", () => {
      // KAOIRO_RUNNER_DIR is explicitly left UNSET (unlike every other test
      // in this file, which overrides it to a fixed temp dir) so
      // kaoiro_config_dir genuinely runs its own uname branch here — round-1
      // review M-1: before the fix, this function always called bare
      // `uname -s`, so on a real-Linux CI host, os (from KAOIRO_UNAME) and
      // config_dir (from the real kernel) could disagree about which OS this
      // run is for. This test fails exactly that way if the fix regresses,
      // since this suite always runs on Linux.
      const revision = revisionOf("bootstrap-darwin-config-dir-parity");
      const archive = makeReleaseTarball(work, revision);

      const result = runScript(
        bootstrapScript,
        ["--install-dir", root, archive, "--dry-run"],
        { HOME: home, KAOIRO_UNAME: "Darwin", KAOIRO_RUNNER_DIR: undefined,
          KAOIRO_LAUNCHCTL: launchctlStub() },
      );

      expect(result.status).toBe(0);
      const darwinConfigDir = join(home, "Library", "Application Support", "kaoiro");
      const linuxConfigDir = join(home, ".config", "kaoiro");
      expect(result.stderr).toContain(darwinConfigDir);
      expect(result.stderr).not.toContain(linuxConfigDir);
    });

    it("kaoiro_install_root も KAOIRO_UNAME seam を使い、既定 root が os 判定と食い違わない(issue #314 round3 nit)", () => {
      // Same class of regression this file already pins for
      // kaoiro_config_dir (above), for kaoiro_install_root: before round-3
      // it called bare `uname -s`, so on this (Linux) CI host, os (from
      // KAOIRO_UNAME=Darwin) and the DEFAULT install root (from the real
      // kernel) could disagree about which OS a run is for. --install-dir
      // is omitted so kaoiro_install_root's own branch actually runs.
      const revision = revisionOf("bootstrap-darwin-install-root-parity");
      const archive = makeReleaseTarball(work, revision);

      // KAOIRO_RUNNER_INSTALL_DIR: undefined — same reason as the
      // --install-dir-omitted tests above: an ambient value on the host/CI
      // would win kaoiro_install_root's first branch and silently divert
      // this test off the Darwin `uname` branch it exists to exercise.
      const result = runScript(bootstrapScript, [archive, "--dry-run"], {
        HOME: home,
        KAOIRO_RUNNER_DIR: configDir,
        KAOIRO_UNAME: "Darwin",
        KAOIRO_RUNNER_INSTALL_DIR: undefined,
        KAOIRO_LAUNCHCTL: launchctlStub({ loaded: false }),
      });

      expect(result.status).toBe(0);
      const darwinInstallRoot = join(home, "Library", "Application Support", "kaoiro");
      const linuxInstallRoot = join(home, ".local", "share", "kaoiro");
      expect(result.stderr).toContain(`install root: ${darwinInstallRoot}`);
      expect(result.stderr).not.toContain(linuxInstallRoot);
    });
  });

  describe("冪等な再実行", () => {
    it("unit file の内容が同じ2回目の実行では daemon-reload を呼ばない", () => {
      writeConfig();
      const first = revisionOf("bootstrap-idem-1");
      bootstrap([makeReleaseTarball(work, first)]);
      const firstCalls = readCalls();
      expect(firstCalls.filter((l) => l.startsWith("--user daemon-reload")).length).toBe(1);

      // Second run, SAME --install-dir (so @@DEPLOY_DIR@@ renders
      // identically) and a different release id — install/switch are
      // independently idempotent-safe; only the unit file's own diff
      // matters to this test.
      const second = revisionOf("bootstrap-idem-2");
      const result = bootstrap([makeReleaseTarball(work, second)]);
      expect(result.status).toBe(0);

      const secondCalls = readCalls().slice(firstCalls.length);
      expect(secondCalls.filter((l) => l.startsWith("--user daemon-reload")).length).toBe(0);
      expect(secondCalls.some((l) => l.startsWith("--user enable --now"))).toBe(true);
      expect(result.stderr).toContain("unit file unchanged");
    });

    it("unit file の内容が変わり、かつ稼働中なら書き換えるが再起動はせず、operator に委ねる", () => {
      writeConfig();
      const first = revisionOf("bootstrap-changed-1");
      bootstrap([makeReleaseTarball(work, first)]);

      // A DIFFERENT --install-dir changes @@DEPLOY_DIR@@'s rendered value,
      // so the unit file genuinely differs this time. The stub reports
      // kaoiro-runner as currently active.
      const otherRoot = join(dir, "install-root-2");
      const second = revisionOf("bootstrap-changed-2");
      const archive = makeReleaseTarball(work, second);
      const result = bootstrap(
        [archive],
        { KAOIRO_SYSTEMCTL: systemctlStub({ activeService: "kaoiro-runner" }) },
        otherRoot,
      );

      expect(result.status).toBe(0);
      expect(result.stderr).toContain("does NOT restart it for you");
      // The printed hint names whatever $systemctl_bin actually resolved to
      // (the fake stub's own path here), not a hardcoded "systemctl" —
      // checking the fixed suffix is what stays true either way.
      expect(result.stderr).toContain("--user restart kaoiro-runner");
      const calledLines = readCalls();
      expect(calledLines.some((l) => l.startsWith("--user daemon-reload"))).toBe(true);
      expect(calledLines.some((l) => l.includes("restart"))).toBe(false);
      const unitPath = join(home, ".config", "systemd", "user", "kaoiro-runner.service");
      expect(readFileSync(unitPath, "utf8")).toContain(`${otherRoot}/current/deploy`);
    });
  });

  describe("render の sed 置換値 escape (issue #314 round1 S-1)", () => {
    it("install root に & / | を含んでも @@DEPLOY_DIR@@ を正しい literal path に解決する", () => {
      writeConfig();
      // sed's own RHS specials: `&` (whole match) and `|` (this script's own
      // delimiter). Both are REAL, valid path-component bytes on Linux — an
      // install root is not guaranteed to avoid them. (`\` is pinned
      // separately below, via $HOME rather than the install root — see that
      // test for why.)
      for (const fragment of ["a&b", "a|b"]) {
        const weirdRoot = join(dir, `install-root-${fragment}`);
        const revision = revisionOf(`bootstrap-sed-escape-${fragment}`);
        const archive = makeReleaseTarball(work, revision);

        const result = bootstrap([archive], {}, weirdRoot);

        expect(result.status).toBe(0);
        const unitPath = join(home, ".config", "systemd", "user", "kaoiro-runner.service");
        const content = readFileSync(unitPath, "utf8");
        expect(content).toContain(`${weirdRoot}/current/deploy`);
        expect(content).not.toContain("@@DEPLOY_DIR@@");
      }
    });

    it("$HOME に \\ を含んでも launchd plist の @@HOME@@ を正しい literal path に解決する", () => {
      // The install ROOT deliberately does NOT carry a backslash here: GNU
      // tar's `-C` argument goes through tar's OWN backslash-unquoting
      // before kaoiro-runner-install.sh ever runs (measured live —
      // `tar xzf ... -C "a\1b/dir"` fails to open a directory that
      // demonstrably exists, because tar reads `\1` as an octal escape and
      // looks for a mangled name instead). That is a pre-existing tar
      // behavior on a script this round's scope explicitly leaves untouched
      // (install.sh), not a property of sed_escape_replacement, so this test
      // exercises the same `\` character through $HOME / the launchd plist
      // instead — a path render_launchd_plist substitutes directly and tar
      // never sees.
      writeConfig();
      const weirdHome = join(dir, "home-a\\1b");
      mkdirSync(weirdHome, { recursive: true });
      const revision = revisionOf("bootstrap-sed-escape-home-backslash");
      const archive = makeReleaseTarball(work, revision);

      const result = runScript(
        bootstrapScript,
        ["--install-dir", root, archive],
        {
          HOME: weirdHome,
          KAOIRO_RUNNER_DIR: configDir,
          KAOIRO_UNAME: "Darwin",
          KAOIRO_LAUNCHCTL: launchctlStub({ loaded: false }),
        },
      );

      expect(result.status).toBe(0);
      const plistPath = join(weirdHome, "Library", "LaunchAgents", "com.kaoiro.runner.plist");
      const content = readFileSync(plistPath, "utf8");
      expect(content).toContain(`${weirdHome}/Library/Logs/kaoiro/runner.log`);
      expect(content).not.toContain("@@HOME@@");
    });

    it("install root に改行を含む場合は拒否し、何も配置しない", () => {
      // Exit 64, not 70: round-2 N-3 moved this rejection to arg parsing
      // (see the "--dry-run" describe block), so a REAL run now hits it
      // there too — before the wizard, install or switch ever run, not
      // deep inside apply_systemd after all of them already have. The
      // render-level reject_newline this test used to reach directly is
      // kept as defense in depth (round-2 review: harmless), but is no
      // longer this script's own path to a newline-containing root.
      writeConfig();
      const weirdRoot = join(dir, "install-root-with\nnewline");
      const revision = revisionOf("bootstrap-newline-reject");
      const archive = makeReleaseTarball(work, revision);

      const result = bootstrap([archive], {}, weirdRoot);

      expect(result.status).toBe(64);
      expect(result.stderr).toContain("must not contain a newline");
      expect(existsSync(join(home, ".config", "systemd", "user"))).toBe(false);
      expect(readCalls()).toEqual([]);
    });
  });

  describe("token を一切表示しない", () => {
    it("runner.env の内容がどのモードの stdout/stderr にも現れない", () => {
      writeConfig();
      const revision = revisionOf("bootstrap-token-safety");
      const archive = makeReleaseTarball(work, revision);

      const scenarios = [
        bootstrap([archive, "--dry-run"]),
        bootstrap([archive]),
        bootstrap([archive, "--reconfigure"]),
        bootstrap([archive], { KAOIRO_UNAME: "NotAnOS" }),
      ];
      for (const result of scenarios) {
        expect(result.stdout).not.toContain(TOKEN);
        expect(result.stderr).not.toContain(TOKEN);
      }
    });
  });
});

// Separate top-level describe: unlike the suite above, these cases need no
// release tarball, install root, or fake service manager — only
// kaoiro-runner-common.sh's kaoiro_config_dir in isolation, compared against
// the TS function it claims to mirror.
describe("kaoiro_config_dir と resolveConfigDir の parity (issue #314 round1 M-1)", () => {
  // Same 4 shapes setup.test.ts's own resolveConfigDir suite pins on the TS
  // side (override / darwin / XDG set / XDG absent) — this proves the SHELL
  // side agrees with it, not merely that each agrees with itself.
  const cases: Array<{
    name: string;
    shellEnv: Record<string, string | undefined>;
    tsEnv: Record<string, string | undefined>;
    platform: string;
    home: string;
  }> = [
    {
      name: "KAOIRO_RUNNER_DIR が最優先",
      shellEnv: {
        HOME: "/Users/me",
        KAOIRO_UNAME: "Darwin",
        KAOIRO_RUNNER_DIR: "/custom",
        XDG_CONFIG_HOME: "/xdg",
      },
      tsEnv: { KAOIRO_RUNNER_DIR: "/custom", XDG_CONFIG_HOME: "/xdg" },
      platform: "darwin",
      home: "/Users/me",
    },
    {
      name: "Darwin は Application Support 配下",
      shellEnv: { HOME: "/Users/me", KAOIRO_UNAME: "Darwin" },
      tsEnv: {},
      platform: "darwin",
      home: "/Users/me",
    },
    {
      name: "XDG_CONFIG_HOME を尊重する (Linux)",
      shellEnv: { HOME: "/home/me", KAOIRO_UNAME: "Linux", XDG_CONFIG_HOME: "/xdg" },
      tsEnv: { XDG_CONFIG_HOME: "/xdg" },
      platform: "linux",
      home: "/home/me",
    },
    {
      name: "XDG_CONFIG_HOME 未設定なら ~/.config (Linux)",
      shellEnv: { HOME: "/home/me", KAOIRO_UNAME: "Linux" },
      tsEnv: {},
      platform: "linux",
      home: "/home/me",
    },
  ];

  for (const c of cases) {
    it(`${c.name}: shell (kaoiro_config_dir) と TS (resolveConfigDir) が同じ path を返す`, () => {
      const result = configDirViaShell(c.shellEnv);
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe(resolveConfigDir(c.tsEnv, c.platform, c.home));
    });
  }

  it("HOME が未設定なら KAOIRO_RUNNER_DIR を案内して exit 非 0", () => {
    const result = configDirViaShell({});
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("KAOIRO_RUNNER_DIR");
  });
});
