import "./fixtures/test-isolation.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync,
  mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const entry = fileURLToPath(
  new URL("../../standalone/runner/standalone-runner", import.meta.url),
);
const host = "trial-" + "a".repeat(16);
const token = "1".repeat(64);
const pair = host + "\n" + token + "\n";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "trial-runner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const env = join(home, "runner.env");
  const config = join(home, "runner.config.json");
  const deploy = join(root, "current", "deploy");
  mkdirSync(deploy, { recursive: true });
  const install = join(deploy, "kaoiro-runner-engines.sh");
  const calls = join(root, "calls");
  writeFileSync(install, `#!/bin/sh
test -z "$KAOIRO_RUNNER_ENV$KAOIRO_NODE" || exit 2
test "$KAOIRO_RUNNER_CONFIG" = "$HOME/runner.effective.json" || exit 2
echo "$@" >> "$KAOIRO_TRIAL_ROOT/calls"
exit "\${RESULT:-0}"
`, { mode: 0o755 });
  writeFileSync(join(deploy, "kaoiro-runner-launch.sh"), `#!/bin/sh
echo launch >> "$KAOIRO_TRIAL_ROOT/calls"
`, { mode: 0o755 });

  function run(args, input = "", status = 0, extra = {}) {
    const result = spawnSync(entry, args, {
      input, encoding: "utf8",
      env: {
        ...process.env, KAOIRO_TRIAL_STATE: root, KAOIRO_TRIAL_ROOT: root,
        ...extra,
      },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, status, result.stderr);
    assert.equal(result.stdout, "");
    assert.ok(!result.stderr.includes(token));
    return result.stderr;
  }
  return { root, home, env, config, run, calls };
}

const read = path => readFileSync(path, "utf8");
const mode = path => statSync(path).mode & 0o777;

test("provision persists the pair and preserves later settings", t => {
  const { run, home, env, config } = fixture(t);
  run(["provision"], pair);
  assert.equal(mode(home), 0o700);
  assert.equal(mode(env), 0o600);
  assert.equal(mode(config), 0o600);
  assert.equal(read(env), "KAOIRO_RUNNER_TOKEN=" + token + "\n");
  assert.deepEqual(JSON.parse(read(config)), {
    host_id: host, server_url: "ws://server:4000/runner",
    cwd_allowlist: ["/workspace"], capabilities: ["claude-code"],
  });
  const later = JSON.stringify({ ...JSON.parse(read(config)), max_agents: 2 });
  writeFileSync(config, later);
  const before = [statSync(env).ino, statSync(config).ino];
  run(["provision", "codex"], pair);
  assert.equal(read(config), later);
  assert.deepEqual([statSync(env).ino, statSync(config).ino], before);
});

test("resume either interrupted write, reject conflicts before repair", t => {
  const { run, env, config } = fixture(t);
  const provision = ["provision", "claude-code", "codex"];
  run(provision, pair);
  const original = [read(env), read(config)];
  assert.deepEqual(JSON.parse(read(config)).capabilities, provision.slice(1));
  const otherToken = pair.replace(token, "2".repeat(64));
  const otherHost = pair.replace(host, "trial-" + "b".repeat(16));
  const error = run(provision, otherToken, 78);
  assert.match(error, /token/);
  assert.ok(!error.includes("2".repeat(64)));
  assert.match(run(provision, otherHost, 78), /host ID/);
  assert.deepEqual([read(env), read(config)], original);
  for (const [missing, conflict] of [[config, otherToken], [env, otherHost]]) {
    unlinkSync(missing);
    run(provision, conflict, 78);
    assert.ok(!existsSync(missing));
    run(provision, pair);
    assert.deepEqual([read(env), read(config)], original);
  }
});

test("reject malformed streams and refuse to source modified state", t => {
  const { run, home, env, config, calls } = fixture(t);
  for (const input of [
    "", pair.trimEnd(), pair + "\n", pair.replace("\n", "\r\n"),
    pair.replace("trial-", ""), pair.replace("1", "g"),
  ]) run(["provision"], input, 78);
  run(["provision", "unknown"], pair, 78);
  assert.deepEqual(readdirSync(home), []);
  run(["provision"], pair);
  writeFileSync(config, "{");
  run(["provision"], pair, 78);
  chmodSync(env, 0o644);
  run(["engines"], "", 78);
  chmodSync(env, 0o600);
  writeFileSync(env, read(env) + "echo extra\n");
  run(["engines"], "", 78);
  assert.ok(!existsSync(calls));
});

test("root and a redirected home cannot start setup", t => {
  const { run, root, home } = fixture(t);
  writeFileSync(join(root, "id"), "#!/bin/sh\necho 0\n", { mode: 0o755 });
  run(["provision"], pair, 78, { PATH: root + ":" + process.env.PATH });
  assert.ok(!existsSync(home));
  symlinkSync(root, home);
  run(["provision"], pair, 78);
});

test("no install without configuration, retry after a failed download", t => {
  const { run, root, calls } = fixture(t);
  assert.match(run(["engines"], "", 78), /provision/);
  assert.ok(!existsSync(calls));
  run(["provision"], pair);
  assert.match(run(["engines"], "", 1, { RESULT: "1" }), /retry engines/);
  run(["engines"], "", 0, {
    KAOIRO_RUNNER_ENV: "other.env",
    KAOIRO_RUNNER_CONFIG: "other.json",
    KAOIRO_NODE: "other-node",
  });
  assert.equal(read(calls), ("install --install-dir " + root + "\n").repeat(2));
});

test("run requires a writable mount and installs before launch", {
  skip: process.platform !== "linux",
}, t => {
  const { run, root, calls } = fixture(t);
  assert.match(run([], "", 78), /provision/);
  run(["provision"], pair);
  const mount = { KAOIRO_TRIAL_WORKSPACE: "/dev/shm" };
  for (const path of [join(root, "missing"), root, "/sys"]) {
    const err = run(["run"], "", 78, { KAOIRO_TRIAL_WORKSPACE: path });
    assert.match(err, /mount a writable folder/);
  }
  assert.ok(!existsSync(calls));
  run(["run"], "", 1, { ...mount, RESULT: "1" });
  run([], "", 0, mount);
  const install = "install --install-dir " + root + "\n";
  assert.equal(read(calls), install + install + "launch\n");
});

test("both deploy scripts receive only available engines", {
  skip: process.platform !== "linux",
}, t => {
  const { root, config, run } = fixture(t);
  run(["provision", "claude-code", "codex"], pair);
  const original = read(config);
  const requested = statSync(config).ino;
  const expected = { ...JSON.parse(original), capabilities: ["claude-code"] };
  const deploy = join(root, "current", "deploy");
  const dist = join(root, "current", "dist");
  mkdirSync(dist);
  writeFileSync(join(dist, "kaoiro.mjs"), "");
  for (const name of [
    "kaoiro-runner-common.sh", "kaoiro-runner-engines.sh",
    "kaoiro-runner-launch.sh", "verify-release.mjs",
  ]) {
    const source = new URL("../../runner/deploy/" + name, import.meta.url);
    copyFileSync(source, join(deploy, name));
  }
  // Exercise both real deploy scripts up to their Node command boundaries.
  writeFileSync(join(root, "node"), `#!/bin/sh
case "$1" in
  */state.mjs) exec "$REAL_NODE" "$@" ;;
  */verify-release.mjs) exit 0 ;;
esac
case "$2" in
  engines) cat "$KAOIRO_RUNNER_CONFIG" > "$0.install" ;;
  runner) cat "$3" > "$0.launch" ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
  for (const command of ["engines", "run"]) {
    const err = run([command], "", 0, {
      PATH: root + ":" + process.env.PATH, REAL_NODE: process.execPath,
      KAOIRO_TRIAL_WORKSPACE: "/dev/shm", KAOIRO_RUNNER_CONFIG: config,
      KAOIRO_TRIAL_CODEX_KERNEL: "ignored",
    });
    assert.equal(err.match(/Codex is unavailable/g)?.length, 1);
    const record = join(root, "node.install");
    assert.deepEqual(JSON.parse(read(record)), expected);
    unlinkSync(record);
    assert.equal(read(config), original);
    assert.equal(statSync(config).ino, requested);
  }
  assert.deepEqual(JSON.parse(read(join(root, "node.launch"))), expected);
});

test("replace stale state without writing through links", t => {
  const { run, home, config } = fixture(t);
  run(["provision"], pair);
  const original = read(config);
  const file = join(home, "runner.effective.json");
  for (const create of [symlinkSync, linkSync, () => {
    writeFileSync(file, '{"capabilities":["codex"]}');
    chmodSync(file, 0o644);
  }]) {
    create(config, file);
    assert.equal(run(["engines"]), "");
    assert.equal(read(config), original);
    assert.ok(lstatSync(file).isFile());
    assert.equal(statSync(file).nlink, 1);
    assert.equal(mode(file), 0o600);
    assert.deepEqual(JSON.parse(read(file)), JSON.parse(original));
    unlinkSync(file);
  }
});

test("stop before acquisition on invalid or unavailable selections", t => {
  const { run, calls, home, config } = fixture(t);
  run(["provision", "codex"], pair);
  assert.match(run(["engines"], "", 78), /Codex is unavailable/);
  for (const [raw, reason] of [
    ["{}", /set capabilities/],
    ["{", /cannot read runner.config.json/],
    ['{"capabilities":[]}', /no available engine/],
    ['{"capabilities":1}', /set capabilities/],
  ]) {
    writeFileSync(config, raw);
    assert.match(run(["engines"], "", 78), reason);
  }
  writeFileSync(config, '{"capabilities":["claude-code"]}');
  mkdirSync(join(home, "runner.effective.json"));
  const before = readdirSync(home);
  run(["engines"], "", 1);
  assert.deepEqual(readdirSync(home), before);
  assert.ok(!existsSync(calls));
});
