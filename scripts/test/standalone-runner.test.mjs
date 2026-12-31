import "./fixtures/test-isolation.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync,
  mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { en } from "../../standalone/runner/messages/en.mjs";
import { ja } from "../../standalone/runner/messages/ja.mjs";

const entry = fileURLToPath(
  new URL("../../standalone/runner/standalone-runner", import.meta.url),
);
const host = "trial-" + "a".repeat(16);
const token = "1".repeat(64);
// How to use each engine, which every record with it needs.
const plan = "claude-code-method-plan-v1";
const codexPlan = "codex-method-plan-v1";
const codexKey = "codex-method-key-v2";
const museAccount = "muse-method-account-v1";
const museKey = "muse-method-key-v2";
const grokAccount = "grok-method-account-v1";
const grokKey = "grok-method-key-v2";
const methods = { "claude-code": plan, claude: plan, codex: codexPlan,
  grok: grokAccount, muse: museAccount };
const used = ids => ids.map(id => methods[id]).filter(Boolean);
const pair = host + "\n" + token + "\n";
const launched = "launch standalone=true\n";
const installed = ["claude-code", "codex"];
const acquired = ["antigravity", "grok", "muse"];

// Make exactly these engines available in a copy of the runner, whichever of
// them the trial offers. Importing the copy proves it.
function setAvailable(bin, ids) {
  const list = join(bin, "engines.mjs");
  writeFileSync(list, read(list) + `
for (const engine of engines) {
  if (${JSON.stringify(ids)}.includes(engine.id)) delete engine.unavailable;
  else engine.unavailable = unavailable;
}
`);
  assert.deepEqual(available(list), [...ids].sort());
}

function available(list) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e",
    "const { engines } = await import(process.argv[1]);" +
    "console.log(JSON.stringify(engines.filter(engine =>" +
    " !engine.unavailable).map(engine => engine.id)));",
    pathToFileURL(list).href], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).sort();
}

// Offering another engine changes this list in the same commit.
test("the trial offers exactly the approved engines", () => {
  assert.deepEqual(available(join(dirname(entry), "engines.mjs")),
    ["antigravity", "claude-code", "codex", "grok", "muse"]);
});

// The names from which Grok, three of them, and Muse Code take a key.
const outerKeys = ["XAI_API_KEY", "GROK_CODE_XAI_API_KEY", "CURSOR_API_KEY",
  "META_API_KEY"];
const noOuterKey = outerKeys.map(name =>
  `test -z "\${${name}+set}" || exit 2`).join("\n");

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "trial-runner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  cpSync(dirname(entry), bin, { recursive: true });
  setAvailable(bin, installed);
  const home = join(root, "home");
  const env = join(home, "runner.env");
  const config = join(home, "runner.config.json");
  const deploy = join(root, "current", "deploy");
  mkdirSync(deploy, { recursive: true });
  const install = join(deploy, "kaoiro-runner-engines.sh");
  const calls = join(root, "calls");
  writeFileSync(install, `#!/bin/sh
test -z "$KAOIRO_RUNNER_ENV$KAOIRO_NODE$KAOIRO_STANDALONE" || exit 2
test -z "\${MUSE_DISABLE_APPROVAL_JUDGE+set}" || exit 2
test -z "\${MUSE_CONTRIBUTOR_MODE+set}" || exit 2
test -z "\${KAOIRO_TRIAL_ANTIGRAVITY_DN+set}" || exit 2
test -z "\${KAOIRO_GROK_API_KEY_FILE+set}" || exit 2
${noOuterKey}
test "$KAOIRO_RUNNER_CONFIG" = "$HOME/runner.effective.json" || exit 2
echo "$@" >> "$KAOIRO_TRIAL_ROOT/calls"
[ -z "\${NOTICE_ORDER-}" ] || echo "installer started"
exit "\${RESULT:-0}"
`, { mode: 0o755 });
  writeFileSync(join(deploy, "kaoiro-runner-launch.sh"), `#!/bin/sh
${noOuterKey}
echo "launch standalone=$KAOIRO_STANDALONE" >> "$KAOIRO_TRIAL_ROOT/calls"
echo "trust=\${KAOIRO_MUSE_TRUST_WORKSPACE-unset}" \\
  "judge=\${MUSE_DISABLE_APPROVAL_JUDGE-unset}" \\
  "folder=\${KAOIRO_TRIAL_HOST_FOLDER-unset}" > "$KAOIRO_TRIAL_ROOT/launch-env"
echo "dn=\${KAOIRO_TRIAL_ANTIGRAVITY_DN-unset}" > "$KAOIRO_TRIAL_ROOT/launch-dn"
echo "file=\${KAOIRO_GROK_API_KEY_FILE-unset}" > "$KAOIRO_TRIAL_ROOT/launch-grok"
echo "training=\${MUSE_CONTRIBUTOR_MODE-unset}" \
  > "$KAOIRO_TRIAL_ROOT/launch-training"
`, { mode: 0o755 });

  function run(args, input = "", status = 0, extra = {}) {
    if (args[0] === "engines") {
      for (const name of ["claude-agent-sdk", "codex"]) {
        mkdirSync(join(root, "engines", `${name}-linux-${process.arch}@1`),
          { recursive: true });
      }
    }
    const result = spawnSync(join(bin, "standalone-runner"), args, {
      input, encoding: "utf8",
      env: {
        ...process.env, TMPDIR: root,
        KAOIRO_TRIAL_STATE: root, KAOIRO_TRIAL_ROOT: root,
        ...extra,
      },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, status, result.stderr);
    if (status === null) assert.equal(result.signal, "SIGTERM");
    assert.equal(result.stdout, "");
    assert.ok(!result.stderr.includes(token));
    return result.stderr;
  }
  // Only the wizard calls these steps. No container command exposes them.
  function step(...args) {
    const command = [join(bin, "state.mjs"), ...args];
    const result = spawnSync(process.execPath, command, {
      encoding: "utf8", env: { ...process.env, HOME: home },
    });
    return [result.status, result.stderr];
  }
  function complete() {
    const { capabilities } = JSON.parse(read(config));
    // Only the engines that this fixture offers get a line.
    const ids = ["claude", ...installed].filter(id => capabilities.includes(id));
    assert.deepEqual(step("manual", ...used(ids)), [0, ""]);
  }
  return { root, bin, home, env, config, run, calls, step, complete };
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
  const { run, root, calls, complete } = fixture(t);
  assert.match(run([], "", 78), /provision/);
  run(["provision"], pair);
  const mount = { KAOIRO_TRIAL_WORKSPACE: "/dev/shm" };
  for (const path of [join(root, "missing"), root, "/sys"]) {
    const err = run(["run"], "", 78, { KAOIRO_TRIAL_WORKSPACE: path });
    assert.match(err, /mount a writable folder/);
  }
  assert.ok(!existsSync(calls));
  run(["run"], "", 1, { ...mount, RESULT: "1" });
  complete();
  assert.match(run([], "", 0, mount), /billing/);
  const install = "install --install-dir " + root + "\n";
  assert.equal(read(calls), install + install + launched);
});

test("both deploy scripts receive only available engines", {
  skip: process.platform !== "linux",
}, t => {
  const { root, config, run, complete } = fixture(t);
  run(["provision", "claude-code", "codex"], pair);
  const saved = JSON.parse(read(config));
  const original = JSON.stringify(
    { ...saved, capabilities: ["codex", "muse", "claude-code"] });
  writeFileSync(config, original);
  complete();
  const requested = statSync(config).ino;
  const expected = { ...saved, codex: { auth_mode: "chatgpt" } };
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
  */state.mjs|*/notice.mjs) exec "$REAL_NODE" "$@" ;;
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
    });
    assert.equal(err.match(/Muse Code is not supported/g)?.length, 1);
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

const cli = ["cli", "claude-code"];
const mount = { KAOIRO_TRIAL_WORKSPACE: "/dev/shm" };
const linux = { skip: process.platform !== "linux" };

function cache(root, name = "claude-agent-sdk-linux-x64@0.3.347",
  path = ["claude"]) {
  const store = join(root, "engines");
  const pkg = join(store, name);
  const binary = join(pkg, ...path);
  mkdirSync(dirname(binary), { recursive: true });
  writeFileSync(binary, `#!/bin/sh
test "$HOME" = "$KAOIRO_TRIAL_STATE/home" || exit 7
test -z "$CLAUDE_CONFIG_DIR" || exit 8
test "$PWD" != "$HOME" && test -z "$(ls -A)" || exit 9
printf '%s\\n' cli "$@" >> "$KAOIRO_TRIAL_ROOT/calls"
echo terminal-only >&2
if [ "$1" = cancel ]; then kill -TERM "$$"; fi
exit "\${CLI_RESULT:-0}"
`, { mode: 0o700 });
  return { store, pkg, binary };
}

test("a CLI session never records consent to manual billing", linux, t => {
  const { root, home, calls, run, step, complete } = fixture(t);
  const choice = join(home, "claude-choice");
  const { store } = cache(root);
  mkdirSync(join(store, "codex-linux-x64@1"));
  mkdirSync(join(store, ".staging-test"));
  run(cli, "", 78);
  assert.equal(step("manual")[0], 78);
  run(["provision"], pair);
  for (const args of [["manual"], ["manual", "claude-code"], ["begin"],
    ["select", "claude-code"], ["cli"], ["cli", "unknown"], ["check"]]) {
    run(args, "", 78);
  }
  assert.ok(!existsSync(choice));
  assert.ok(!existsSync(calls));
  mkdirSync(join(home, ".claude"));
  const files = [".claude.json", ".gitconfig", ".claude/settings.json"];
  for (const name of files) writeFileSync(join(home, name), "{}");
  const args = [...cli, "auth", "login", "two words", "*"];
  run(cli, "", 1, { RESULT: "1" });
  assert.doesNotMatch(read(calls), /^cli$/m);
  for (const rc of [5, 0]) {
    const err = run(args, "", rc, {
      CLI_RESULT: String(rc), CLAUDE_CONFIG_DIR: root,
    });
    assert.match(err, /terminal-only/);
    assert.ok(read(calls).endsWith("cli\nauth\nlogin\ntwo words\n*\n"));
    assert.ok(!existsSync(choice));
    assert.match(run([], "", 78, mount), /incomplete/);
  }
  run([...cli, "cancel"], "", null);
  assert.ok(!existsSync(choice));
  assert.match(run([], "", 78, mount), /incomplete/);
  assert.doesNotMatch(read(calls), /launch/);
  // Each start takes the trial lock, whose file stays (issue #1781).
  assert.deepEqual(readdirSync(home).sort(), [
    ".claude", ".claude.json", ".gitconfig", "runner.config.json",
    "runner.effective.json", "runner.env", "trial.lock",
  ]);
  for (let i = 0; i < 2; ++i) {
    complete();
    assert.equal(read(choice), `claude-code-v2\n${plan}\n`);
    assert.equal(mode(choice), 0o600);
    const start = run([], "", 0, mount);
    assert.match(start, /billing or destination/);
    assert.doesNotMatch(start, /terminal-only/);
    assert.ok(read(calls).endsWith(launched));
  }
  run(cli, "", 0);
  assert.equal(read(choice), `claude-code-v2\n${plan}\n`);
  assert.match(run([], "", 0, mount), /billing or destination/);
  for (const name of files) assert.equal(read(join(home, name)), "{}");
});

test("reject ambiguous or damaged CLI packages before sign-in", t => {
  const { root, calls, run } = fixture(t);
  run(["provision"], pair);
  const reject = () => assert.match(run(cli, "", 78), /engine-cache/);
  assert.match(run(cli, "", 78), /claude-code is not downloaded/);
  const { store, pkg, binary } = cache(root);
  const old = join(store, "claude-agent-sdk-linux-x64@0.3.300");
  copyFileSync(binary, join(root, "claude"));
  mkdirSync(old);
  copyFileSync(binary, join(old, "claude"));
  reject();
  rmSync(pkg, { recursive: true });
  writeFileSync(pkg, "");
  reject();
  rmSync(old, { recursive: true });
  reject();
  unlinkSync(pkg);
  symlinkSync(root, pkg);
  reject();
  unlinkSync(pkg);
  mkdirSync(pkg);
  reject();
  symlinkSync(join(root, "claude"), binary);
  reject();
  unlinkSync(binary);
  mkdirSync(binary);
  reject();
  rmSync(binary, { recursive: true });
  writeFileSync(binary, "", { mode: 0o600 });
  reject();
  assert.doesNotMatch(read(calls), /^cli$/m);
});

test("recheck private choices and replace links without following them",
  linux, t => {
    const { root, home, config, calls, run, complete } = fixture(t);
    run(["provision"], pair);
    const file = join(home, "claude-choice");
    complete();
    run([], "", 0, mount);
    const other = join(home, "other");
    const good = `claude-code-v2\n${plan}\n`;
    writeFileSync(other, good, { mode: 0o600 });
    for (const change of [
      () => writeFileSync(file, good, { mode: 0o644 }),
      () => writeFileSync(file, "future\n", { mode: 0o600 }),
      () => writeFileSync(file, "", { mode: 0o600 }),
      () => symlinkSync(other, file), () => linkSync(other, file),
    ]) {
      unlinkSync(file);
      change();
      assert.match(run([], "", 78, mount), /Repeat setup/);
      assert.ok(read(calls).endsWith("install --install-dir " + root + "\n"));
      complete();
      assert.ok(lstatSync(file).isFile());
      assert.equal(statSync(file).nlink, 1);
    }
    unlinkSync(file);
    symlinkSync(config, file);
    const original = read(config);
    complete();
    assert.equal(read(config), original);
  });

test("build a closed list even for saved external engines", linux, t => {
  const { home, config, run, calls, root, complete } = fixture(t);
  run(["provision"], pair);
  complete();
  cache(root);
  const external_engines = [{ id: "extra", command: ["unused"] }];
  for (const engine of ["antigravity", "muse", "extra"]) {
    const request = { capabilities: [engine], external_engines };
    writeFileSync(config, JSON.stringify(request));
    run(cli, "", 78);
    run([], "", 78, mount);
    assert.ok(!existsSync(calls));
    request.capabilities.push("claude");
    const raw = JSON.stringify(request);
    writeFileSync(config, raw);
    const err = run([], "", 0, mount);
    assert.match(err, /not supported/);
    assert.match(err, /use "claude-code"/);
    assert.equal(read(config), raw);
    assert.deepEqual(JSON.parse(read(join(home, "runner.effective.json"))),
      { ...request, capabilities: ["claude-code"] });
    unlinkSync(calls);
  }
});

test("stop before acquisition on invalid or unavailable selections", t => {
  const { run, calls, home, config } = fixture(t);
  run(["provision"], pair);
  for (const [raw, reason] of [
    ['{"capabilities":["muse"]}', /Muse Code is not supported/],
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

test("check separates retryable setup from damage without writing", t => {
  const { home, env, config, run, calls, complete } = fixture(t);
  const choice = join(home, "claude-choice");
  const check = (status, reason) =>
    assert.match(run(["check"], "", status), reason);
  check(78, /not started/);
  assert.ok(!existsSync(home));
  run(["provision"], pair);
  check(78, /incomplete/);
  complete();
  const snapshot = () => readdirSync(home).sort().map(name => {
    const { ino, mtimeNs } = lstatSync(join(home, name), { bigint: true });
    return [name, ino, mtimeNs, read(join(home, name))];
  });
  const before = snapshot();
  check(0, /billing/);
  assert.deepEqual(snapshot(), before);

  const [secret, settings] = [read(env), read(config)];
  // Each case starts from completed setup and keeps its record valid.
  for (const [path, data, status, reason] of [
    [config, "{", 1, /cannot read/],
    [config, '{"capabilities":1}', 1, /set capabilities/],
    [config, '{"capabilities":["muse"]}', 78, /no available engine/],
    [config, '{"capabilities":["codex"]}', 78, /do not cover every engine/],
    [config, null, 78, /provision/],
    [env, secret + "echo extra\n", 1, /invalid runner.env/],
    [env, null, 78, /provision/],
  ]) {
    if (data === null) unlinkSync(path);
    else writeFileSync(path, data);
    check(status, reason);
    writeFileSync(path, path === env ? secret : settings, { mode: 0o600 });
  }
  for (const [path, safe] of [[home, 0o700], [env, 0o600], [config, 0o600]]) {
    chmodSync(path, 0o755);
    check(1, /private permissions/);
    chmodSync(path, safe);
  }
  writeFileSync(choice, "future\n");
  check(78, /Repeat setup/);
  unlinkSync(choice);
  mkdirSync(choice);
  check(78, /Repeat setup/);
  assert.ok(!existsSync(calls));
});

test("setup steps change only the record and the available engines", t => {
  const { home, config, run, step, complete } = fixture(t);
  const choice = join(home, "claude-choice");
  run(["provision"], pair);
  const saved = JSON.parse(read(config));
  writeFileSync(config, JSON.stringify(
    { ...saved, capabilities: ["claude", "muse", "extra"], max_agents: 2 }));
  const login = join(home, ".claude.json");
  writeFileSync(login, "{}");
  complete();
  const inode = statSync(login).ino;
  assert.deepEqual(step("begin"), [0, ""]);
  assert.ok(!existsSync(choice));
  assert.deepEqual(step("begin"), [0, ""]);
  assert.equal(statSync(login).ino, inode);
  for (const ids of [[], ["muse"], ["claude-code", "unknown"]]) {
    assert.equal(step("select", ...ids)[0], 78);
  }
  assert.deepEqual(step("select", "claude-code"), [0, ""]);
  assert.deepEqual(JSON.parse(read(config)), { ...saved,
    capabilities: ["claude-code", "muse", "extra"], max_agents: 2 });
  assert.equal(mode(config), 0o600);
  mkdirSync(choice);
  const [status, reason] = step("begin");
  assert.equal(status, 1);
  assert.match(reason, /found a directory/);
  assert.ok(lstatSync(choice).isDirectory());
});

test("start only with an answer for every engine in use", linux, t => {
  const { home, config, run, calls, complete } = fixture(t);
  const choice = join(home, "claude-choice");
  const answers = { "claude-code": "claude-code-v2", codex: "codex-v3" };
  run(["provision", "claude-code", "codex"], pair);
  complete();
  assert.equal(read(choice),
    `claude-code-v2\ncodex-v3\n${plan}\n${codexPlan}\n`);
  assert.match(run([], "", 0, mount), /billing/);
  const { capabilities } = JSON.parse(
    read(join(home, "runner.effective.json")));
  assert.deepEqual(capabilities, Object.keys(answers));
  const launches = () => read(calls).split(launched).length - 1;
  assert.equal(launches(), 1);
  for (const missing of capabilities) {
    // Without Codex this is also the record of an earlier trial version.
    writeFileSync(choice, plan + "\n" + codexPlan + "\n" + capabilities
      .filter(id => id !== missing).map(id => answers[id] + "\n").join(""));
    assert.match(run([], "", 78, mount), /do not cover every engine/);
    assert.equal(launches(), 1, missing);
  }
  // An answer for an engine that is no longer selected does no harm.
  writeFileSync(choice, `claude-code-v2\ncodex-v3\n${codexPlan}\n`);
  writeFileSync(config, JSON.stringify(
    { ...JSON.parse(read(config)), capabilities: ["codex"] }));
  assert.doesNotMatch(run([], "", 0, mount), /billing/);
  assert.equal(launches(), 2);
});

test("declare the ChatGPT model list unless the user chose another", t => {
  const { home, config, run } = fixture(t);
  run(["provision", "codex"], pair);
  const saved = JSON.parse(read(config));
  const codex = { auth_mode: "apikey", internal_subagents: false };
  for (const [given, expected] of [
    [undefined, { auth_mode: "chatgpt" }],
    [{ chatgpt_plan: "plus" },
      { chatgpt_plan: "plus", auth_mode: "chatgpt" }],
    [codex, codex],
  ]) {
    const raw = JSON.stringify({ ...saved, codex: given });
    writeFileSync(config, raw);
    run(["engines"]);
    assert.equal(read(config), raw);
    assert.deepEqual(JSON.parse(read(join(home, "runner.effective.json"))),
      { ...saved, codex: expected });
  }
});

test("a start lists the models of the recorded way to use Codex", linux, t => {
  const { root, home, config, run, step } = fixture(t);
  const choice = join(home, "claude-choice");
  run(["provision", "codex"], pair);
  const saved = JSON.parse(read(config));
  const listed = () =>
    JSON.parse(read(join(home, "runner.effective.json"))).codex.auth_mode;
  for (const [line, mode, other] of [[codexPlan, "chatgpt", "apikey"],
    [codexKey, "apikey", "chatgpt"]]) {
    for (const given of [undefined, {}, { auth_mode: other }]) {
      writeFileSync(config, JSON.stringify({ ...saved, codex: given }));
      assert.deepEqual(step("manual", line), [0, ""]);
      run([], "", 0, mount);
      assert.equal(listed(), mode, line);
      // The other commands also run during setup, which has no record, and
      // keep what the configuration says.
      for (const record of [true, false]) {
        if (!record) unlinkSync(choice);
        for (const command of ["engines", "acquire"]) {
          run([command]);
          assert.equal(listed(), given?.auth_mode ?? "chatgpt", command);
        }
      }
    }
  }
  // Without a record, `check` refuses the start and nothing else does.
  assert.match(run([], "", 78, mount), /setup is incomplete/);
  for (const text of [[], [codexPlan, codexKey], [codexKey, codexKey],
    ["codex-method-key-v3"], ["codex-method-api-v1"], [codexKey + " "],
    ["codex-method-"]]) {
    writeFileSync(choice, ["codex-v3", ...text, ""].join("\n"),
      { mode: 0o600 });
    assert.match(run([], "", 78, mount), /lack a setting you chose/, text);
  }
  assert.equal(read(join(root, "calls")).split(launched).length - 1, 6);
});

test("the installer cannot read what `cli` gets on standard input", linux, t => {
  const { root, run } = fixture(t);
  run(["provision", "codex"], pair);
  const arch = process.arch === "x64" ? "x86_64" : "aarch64";
  const { binary } = cache(root, "codex-linux-x64@1",
    ["vendor", arch + "-unknown-linux-musl", "bin", "codex"]);
  writeFileSync(binary, "#!/bin/sh\ncat > \"$KAOIRO_TRIAL_ROOT/got\"\n");
  const install = join(root, "current", "deploy", "kaoiro-runner-engines.sh");
  writeFileSync(install, "#!/bin/sh\ncat > \"$KAOIRO_TRIAL_ROOT/taken\"\n");
  run(["cli", "codex", "login", "--with-api-key"], "fake-key\nsecond\n");
  assert.equal(read(join(root, "got")), "fake-key\nsecond\n");
  assert.equal(read(join(root, "taken")), "");
});

test("open the Codex CLI of the one downloaded package", linux, t => {
  const { root, calls, run } = fixture(t);
  run(["provision", "codex"], pair);
  const codex = ["cli", "codex", "login", "--device-auth"];
  assert.match(run(codex, "", 78), /codex is not downloaded/);
  const arch = process.arch === "x64" ? "x86_64" : "aarch64";
  const path = ["vendor", arch + "-unknown-linux-musl", "bin", "codex"];
  cache(root);
  cache(root, "codex-linux-x64@0.177.4", path);
  assert.match(run(codex, "", 5, { CLI_RESULT: "5" }), /terminal-only/);
  assert.ok(read(calls).endsWith("cli\nlogin\n--device-auth\n"));
  cache(root, "codex-linux-x64@0.177.3", path);
  assert.match(run(codex, "", 78), /engine-cache/);
});

// Make all five engines available, so a test can select them through the
// state step and then use the commands that setup and start would run.
function offer(t, fx) {
  const { bin } = fx;
  setAvailable(bin, [...installed, ...acquired]);
  // Acquisition itself is tested in standalone-acquire.test.mjs.
  // PLACE leaves a directory of the name acquire.mjs gives, as a fetch that
  // worked does. PROBE_LOCK records whether another open of the trial lock can
  // be taken while the fetch runs.
  writeFileSync(join(bin, "acquire.mjs"), `import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
const args = process.argv.slice(2);
const calls = process.env.KAOIRO_TRIAL_ROOT + "/calls";
appendFileSync(calls, ["acquire", ...args].join(" ") + "\\n");
if (process.env.PROBE_LOCK) {
  const probe = spawnSync("flock", ["-n", process.env.HOME + "/trial.lock", "true"]);
  appendFileSync(calls, "lock-free=" + (probe.status === 0) + "\\n");
}
if (args[4] === process.env.FAIL_ENGINE) {
  console.error("acquire: Fetch failed: 503");
  process.exit(1);
}
if (process.env.PLACE) {
  mkdirSync(process.env.KAOIRO_TRIAL_ROOT + "/engines/" + args[4] +
    "-1-linux-" + process.arch, { recursive: true });
}
`);
  // A CLI of each name on PATH must never start.
  const path = join(fx.root, "path");
  mkdirSync(path);
  for (const name of ["agy", "antigravity", "grok", "muse"]) {
    writeFileSync(join(path, name), `#!/bin/sh
echo "path $0" >> "$KAOIRO_TRIAL_ROOT/calls"
`, { mode: 0o755 });
  }
  function exec(args, extra = {}) {
    // A start that waits for the trial lock would never end.
    const result = spawnSync(join(bin, "standalone-runner"), args, {
      encoding: "utf8", timeout: 60000,
      env: {
        ...process.env, TMPDIR: fx.root, KAOIRO_TRIAL_STATE: fx.root,
        KAOIRO_TRIAL_ROOT: fx.root, PATH: path + ":" + process.env.PATH,
        KAOIRO_TRIAL_HOST_FOLDER: folder, ...extra,
      },
    });
    assert.equal(result.error, undefined);
    return result;
  }
  function run(args, status = 0, extra = {}) {
    const result = exec(args, extra);
    assert.equal(result.status, status, result.stderr);
    return result.stderr;
  }
  function state(args, extra = {}) {
    return spawnSync(process.execPath, [join(bin, "state.mjs"), ...args], {
      encoding: "utf8",
      env: { ...process.env, HOME: fx.home, KAOIRO_TRIAL_HOST_FOLDER: folder,
        ...extra },
    });
  }
  function step(...args) {
    const result = state(args);
    assert.equal(result.status, 0, result.stderr);
  }
  const calls = () => existsSync(fx.calls) ? read(fx.calls) : "";
  return { bin, run, exec, state, step, calls };
}

// The launcher passes the shared folder's host path unchanged.
const folder = "/host/shared folder";
// The wizard always passes one of these two lines with Muse.
const judgeOn = "muse-approval-judge-enabled-v4";
const judge = "muse-approval-judge-disabled-v4";
// And one of these two about Contributor mode.
const trainOn = "muse-contributor-mode-on-v3";
const train = "muse-contributor-mode-off-v3";
// And this one after the user accepted Antigravity's one setting.
const dn = "antigravity-dn-consent-v2";
// And one of these two with Antigravity, for the configured method.
const accountRecord = "antigravity-personal-sign-in-v2";
const keyRecord = "antigravity-gemini-api-key-v2";

test("setup acquires nothing while the three engines are unavailable", t => {
  const { run, root, calls } = fixture(t);
  run(["provision"], pair);
  run(["acquire"]);
  assert.equal(read(calls), "install --install-dir " + root + "\n");
});

test("setup acquires each selected engine in turn and stops at a failure",
  t => {
    const fx = fixture(t);
    const { run, step, calls } = offer(t, fx);
    fx.run(["provision"], pair);
    step("select", "claude-code", "grok");
    run(["acquire"]);
    const install = "install --install-dir " + fx.root + "\n";
    const get = engine => `acquire install --root ${fx.root} --engine ${engine}\n`;
    assert.equal(calls(), install + get("grok"));
    unlinkSync(fx.calls);
    step("select", ...acquired);
    run(["acquire"]);
    assert.equal(calls(), install + acquired.map(get).join(""));
    unlinkSync(fx.calls);
    const err = run(["acquire"], 1, { FAIL_ENGINE: "grok" });
    assert.match(err, /acquire: Fetch failed: 503/);
    assert.match(err, /grok was not downloaded\. Fix the cause and retry, or deselect grok in setup\./);
    assert.equal(calls(), install + get("antigravity") + get("grok"));
    unlinkSync(fx.calls);
    // A failed regular installation stops before any acquisition.
    run(["acquire"], 1, { RESULT: "1" });
    assert.equal(calls(), install);
  });

// Only the `engines` step fetches the three engines at a start, and only the
// ones with no directory (below). The common installation of Claude Code and
// Codex also runs here, so these claims name the three engines.
test("the runner and cli never fetch the three engines", linux, t => {
  const fx = fixture(t);
  const { run, step, calls } = offer(t, fx);
  fx.run(["provision"], pair);
  step("select", ...acquired);
  step("account-set");
  step("manual", ...used(acquired), "muse", train, judge, dn, accountRecord);
  const install = "install --install-dir " + fx.root + "\n";
  run(["run"], 0, mount);
  assert.equal(calls(), install + launched);
  unlinkSync(fx.calls);
  const store = join(fx.root, "engines");
  for (const engine of acquired) {
    const args = ["cli", engine, "login", "two words"];
    assert.match(run(args, 78), new RegExp(engine + " is not downloaded"));
    // uname -m names the architecture differently from acquire.mjs.
    const other = process.arch === "x64" ? "x86_64" : "aarch64";
    mkdirSync(join(store, `${engine}-1-linux-${other}`), { recursive: true });
    assert.match(run(args, 78), /not downloaded/);
    const { binary } = cache(fx.root, `${engine}-1-linux-${process.arch}`,
      ["payload", "bin", engine]);
    unlinkSync(fx.calls);
    assert.match(run(args, 5, { CLI_RESULT: "5" }), /terminal-only/);
    assert.equal(calls(), install + "cli\nlogin\ntwo words\n");
    unlinkSync(fx.calls);
    // A replaced file still starts. Starting does not verify the bytes.
    writeFileSync(binary, read(binary) + "# replaced\n");
    run(args);
    unlinkSync(fx.calls);
    cache(fx.root, `${engine}-2-linux-${process.arch}`,
      ["payload", "bin", engine]);
    assert.match(run(args, 78), /engine-cache/);
    assert.equal(calls(), install);
    unlinkSync(fx.calls);
  }
  assert.doesNotMatch(calls(), /acquire|path /);
});

// The stack as the launcher leaves it before its `engines` step: these
// engines are selected and the setup record is complete (issue #1819).
function started(t, ids = acquired, base = ["claude-code"]) {
  const fx = fixture(t);
  const tools = offer(t, fx);
  fx.run(["provision"], pair);
  tools.step("select", ...base, ...ids);
  for (const name of ["claude-agent-sdk", "codex"]) {
    mkdirSync(join(fx.root, "engines", `${name}-linux-${process.arch}@1`),
      { recursive: true });
  }
  if (ids.includes("antigravity")) tools.step("account-set");
  tools.step("manual", ...used([...base, ...ids]),
    ...(ids.includes("muse") ? ["muse", train, judge] : []),
    ...(ids.includes("antigravity") ? [dn, accountRecord] : []));
  return {
    fx, ...tools, store: join(fx.root, "engines"),
    choice: join(fx.home, "claude-choice"),
    install: `install --install-dir ${fx.root}\n`,
    get: engine => `acquire install --root ${fx.root} --engine ${engine}\n`,
  };
}

const arch = process.arch;
const placed = (store, name) =>
  mkdirSync(join(store, name), { recursive: true });
const tree = dir => !existsSync(dir) ? null :
  readdirSync(dir, { withFileTypes: true }).map(entry => {
    const path = join(dir, entry.name);
    const info = lstatSync(path);
    return [entry.name, entry.isDirectory() ? tree(path) : [info.size, info.mtimeMs]];
  });

test("a start fetches the selected engines with no directory and names them",
  linux, t => {
    const { fx, exec, calls, install, get, store } = started(t);
    const first = exec(["engines"]);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout, en.downloading("Antigravity, Grok, Muse Code") + "\n");
    assert.equal(calls(), install + acquired.map(get).join(""));
    // With a directory for each, the next start fetches and says nothing.
    for (const engine of acquired) placed(store, `${engine}-1-linux-${arch}`);
    unlinkSync(fx.calls);
    const second = exec(["engines"]);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(second.stdout, "");
    assert.equal(calls(), install);
  });

test("start announces missing engines before the common installer", linux, t => {
  const { exec, store, calls, get, install } =
    started(t, acquired, ["claude-code", "codex"]);
  for (const name of ["claude-agent-sdk", "codex"]) {
    rmSync(join(store, `${name}-linux-${arch}@1`), { recursive: true });
  }
  const result = exec(["engines"], { NOTICE_ORDER: "1" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout,
    en.downloading("Claude Code, Codex, Antigravity, Grok, Muse Code") +
    "\ninstaller started\n");
  assert.equal(calls(), install + acquired.map(get).join(""));
});

test("start announces each missing common engine in Japanese", linux, t => {
  for (const [stored, display] of [["codex", "Codex"],
    ["claude-agent-sdk", "Claude Code"]]) {
    const { exec, store } = started(t, [], ["claude-code", "codex"]);
    rmSync(join(store, `${stored}-linux-${arch}@1`), { recursive: true });
    const result = exec(["engines"], { KAOIRO_LANG: "ja" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, ja.downloading(display) + "\n");
  }
  const { exec } = started(t, [], ["claude-code", "codex"]);
  assert.equal(exec(["engines"]).stdout, "");
});

test("notice precedes a failing common install", linux, t => {
  const { exec, store } = started(t, [], ["codex"]);
  rmSync(join(store, `codex-linux-${arch}@1`), { recursive: true });
  const result = exec(["engines"], { RESULT: "1", NOTICE_ORDER: "1" });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, en.downloading("Codex") + "\ninstaller started\n");
});

test("a record that setup would refuse fetches and installs nothing",
  linux, t => {
    const { fx, exec, calls, choice, get, install } =
      started(t, acquired, ["claude-code", "codex"]);
    const good = read(choice);
    const write = text => {
      writeFileSync(choice, text);
      chmodSync(choice, 0o600);
    };
    assert.ok(good.includes("codex-v3\n") && good.includes(`muse-v3-trust=${folder}`));
    // The step takes the trial lock first, so that file is the one change.
    const snapshot = () => JSON.stringify(
      tree(fx.home).filter(([name]) => name !== "trial.lock"));
    const lines = good.split("\n").filter(Boolean);
    const change = (from, to) => lines.map(line => line === from ? to : line);
    for (const [why, text] of [
      ["an engine has no record", lines.filter(line => line !== "grok-v3")],
      ["Codex has no record", lines.filter(line => line !== "codex-v3")],
      ["Codex's method is missing", lines.filter(line => line !== codexPlan)],
      ["trust is for another folder",
        lines.map(line => line.startsWith("muse-v3-trust=") ? "muse-v3-trust=/other" : line)],
      ["Muse's method is missing", lines.filter(line => line !== museAccount)],
      ["Muse's answer is missing", lines.filter(line => line !== judge)],
      ["Muse's answer is an old one", change(judge, "muse-approval-judge-disabled-v2")],
      ["Antigravity's setting is missing", lines.filter(line => line !== dn)],
      ["Antigravity's method is the other one", change(accountRecord, keyRecord)],
      ["setup was left half done", null],
    ]) {
      if (text === null) rmSync(choice);
      else write(text.join("\n") + "\n");
      const home = snapshot();
      const result = exec(["engines"]);
      assert.equal(result.status, 78, why + ": " + result.stderr);
      assert.match(result.stderr, /Repeat setup|Start kaoiro again/, why);
      assert.equal(result.stdout, "", why);
      // Not even the common installation of Codex runs.
      assert.equal(calls(), "", why);
      // The record, the config and the rest of home stay as they were.
      assert.equal(snapshot(), home, why);
      write(good);
    }
    // The same stack with a good record fetches, so none of the above was
    // stopped for another reason.
    const result = exec(["engines"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(calls(), install + acquired.map(get).join(""));
  });

test("a start fetches only the engines that are selected and offered", linux, t => {
  const claude = started(t, []);
  const none = claude.exec(["engines"]);
  assert.equal(none.status, 0, none.stderr);
  assert.equal(none.stdout, "");
  assert.equal(claude.calls(), claude.install);
  // Grok stays selected after the trial stops offering it. It is not fetched.
  const both = started(t, ["grok", "muse"]);
  setAvailable(both.fx.bin, [...installed, "muse"]);
  const result = both.exec(["engines"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Grok is not supported/);
  assert.equal(result.stdout, en.downloading("Muse Code") + "\n");
  assert.equal(both.calls(), both.install + both.get("muse"));
  assert.ok(JSON.parse(read(both.fx.config)).capabilities.includes("grok"));
});

test("an engine with any entry of the runtime's name is never touched",
  linux, t => {
    const name = (version = 1) => `grok-${version}-linux-${arch}`;
    const link = store => {
      mkdirSync(store, { recursive: true });
      symlinkSync(join(store, "nowhere"), join(store, name()));
    };
    const holds = {
      "a placed engine": (store, root) =>
        cache(root, name(), ["payload", "bin", "grok"]),
      "an empty directory": store => placed(store, name()),
      "another version": (store, root) =>
        cache(root, name("0.0.1"), ["payload", "bin", "grok"]),
      "a payload with no engine": store => placed(store, `${name()}/payload`),
      "a link to nothing": link,
      "two directories": store => { placed(store, name(1)); placed(store, name(2)); },
    };
    const lacks = {
      "no store": () => {},
      "another architecture": store => placed(store, "grok-1-linux-other"),
      "another engine": store => placed(store, `muse-1-linux-${arch}`),
      "a staging directory": store => placed(store, ".grok-staging-1"),
      "a name with nothing between the two ends": store =>
        placed(store, `grok-linux-${arch}`),
    };
    for (const [why, make] of Object.entries(holds)) {
      const { fx, exec, calls, install, store, step } = started(t, ["grok"]);
      make(store, fx.root);
      // A missing record would stop a start that fetches. This one need not.
      step("begin");
      const before = JSON.stringify(tree(store));
      const result = exec(["engines"]);
      assert.equal(result.status, 0, why + ": " + result.stderr);
      assert.equal(result.stdout, "", why);
      assert.equal(calls(), install, why);
      assert.equal(JSON.stringify(tree(store)), before, why);
    }
    for (const [why, make] of Object.entries(lacks)) {
      const { fx, exec, calls, install, get, store } = started(t, ["grok"]);
      make(store, fx.root);
      const result = exec(["engines"]);
      assert.equal(result.status, 0, why + ": " + result.stderr);
      assert.equal(result.stdout, en.downloading("Grok") + "\n", why);
      assert.equal(calls(), install + get("grok"), why);
    }
    // A store that cannot be read is neither missing nor present.
    const { exec, calls, store, state } = started(t, ["grok"]);
    placed(store, name());
    chmodSync(store, 0);
    try {
      const result = exec(["engines"]);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /cannot read the engine store: EACCES/);
      assert.equal(result.stdout, "");
      assert.equal(calls(), "");
    } finally {
      chmodSync(store, 0o755);
    }
    assert.equal(state(["missing"]).status, 1);
  });

test("a failed fetch stops the start and the next one fetches what is left",
  linux, t => {
    const { fx, exec, run, calls, choice, install, get, store } =
      started(t, ["grok", "muse"]);
    const before = [read(choice), read(fx.config)];
    // A failed common installation stops before any fetch.
    exec(["engines"], { RESULT: "1" });
    assert.equal(calls(), install);
    unlinkSync(fx.calls);
    const failed = exec(["engines"], { PLACE: "1", FAIL_ENGINE: "muse" });
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr,
      /muse was not downloaded\. Fix the cause and retry, or deselect muse in setup\./);
    assert.equal(calls(), install + get("grok") + get("muse"));
    assert.deepEqual(readdirSync(store).sort(), [
      `claude-agent-sdk-linux-${arch}@1`, `codex-linux-${arch}@1`,
      `grok-1-linux-${arch}`,
    ]);
    unlinkSync(fx.calls);
    const again = exec(["engines"], { PLACE: "1" });
    assert.equal(again.status, 0, again.stderr);
    assert.equal(again.stdout, en.downloading("Muse Code") + "\n");
    assert.equal(calls(), install + get("muse"));
    assert.deepEqual([read(choice), read(fx.config)], before);
    unlinkSync(fx.calls);
    run(["run"], 0, mount);
    assert.equal(calls(), install + launched);
  });

test("the notice follows KAOIRO_LANG and names only the missing engines",
  linux, t => {
    const { exec, store } = started(t, ["grok", "muse"]);
    placed(store, `grok-1-linux-${arch}`);
    for (const [lang, catalog] of [["ja", ja], ["en", en], [undefined, en]]) {
      const result = exec(["engines"], { KAOIRO_LANG: lang });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, catalog.downloading("Muse Code") + "\n", String(lang));
    }
    assert.notEqual(ja.downloading("Muse Code"), en.downloading("Muse Code"));
  });

test("setup records trust only for a selected engine and a usable path",
  t => {
    const fx = fixture(t);
    const { state, step } = offer(t, fx);
    const choice = join(fx.home, "claude-choice");
    fx.run(["provision"], pair);
    step("select", "claude-code", "muse");
    for (const [args, extra] of [
      [["muse"], { KAOIRO_TRIAL_HOST_FOLDER: undefined }],
      [["muse"], { KAOIRO_TRIAL_HOST_FOLDER: "shared folder" }],
      [["muse"], { KAOIRO_TRIAL_HOST_FOLDER: "/host/two\nlines" }],
      [["muse"], { KAOIRO_TRIAL_HOST_FOLDER: "/host/tab\tfolder" }],
      [["claude-code"], {}],
      [["grok"], {}],
      [["muse", "muse"], {}],
      [["MUSE_DISABLE_APPROVAL_JUDGE=1"], {}],
      [["muse-approval-judge-disabled-v2"], {}],
      [[judge + "=1"], {}],
    ]) {
      const result = state(["manual", ...args, plan, museAccount, train, judge], extra);
      assert.equal(result.status, 78, JSON.stringify([args, extra]));
      assert.match(result.stderr, /expected (trust|one answer)/);
      assert.ok(!existsSync(choice));
    }
    // Exactly one of the two answers, or nothing is recorded.
    for (const args of [
      [], [judge, judge], [judgeOn, judgeOn], [judgeOn, judge],
      ["muse-approval-judge-disabled-v2"], [judgeOn + "\n"],
    ]) {
      const result = state(["manual", plan, museAccount, train, "muse", ...args]);
      assert.equal(result.status, 78, JSON.stringify(args));
      assert.match(result.stderr, /expected one answer to muse-approval-judge/);
      assert.ok(!existsSync(choice));
    }
    for (const answer of [judge, judgeOn]) {
      step("manual", plan, "muse", museAccount, train, answer);
      assert.equal(read(choice), "claude-code-v2\nmuse-v3\n" +
        `muse-v3-trust=${folder}\n${plan}\n${museAccount}\n${train}\n${answer}\n`);
      assert.equal(mode(choice), 0o600);
      // The answer needs no folder. Without trust it completes no start.
      assert.equal(state(["manual", plan, museAccount, train, answer],
        { KAOIRO_TRIAL_HOST_FOLDER: undefined }).status, 0);
      assert.equal(read(choice),
        `claude-code-v2\nmuse-v3\n${plan}\n${museAccount}\n${train}\n${answer}\n`);
      assert.equal(state(["check"]).status, 78);
    }
    // Neither can outlive the engine's selection.
    step("select", "claude-code");
    assert.equal(state(["manual", plan, "muse"]).status, 78);
    assert.equal(state(["manual", plan, museAccount, train, judge]).status, 78);
    assert.equal(state(["manual", plan, judgeOn]).status, 78);
  });

test("only a record for this exact folder turns on Muse's trust", linux,
  t => {
    const fx = fixture(t);
    const { run, step, calls } = offer(t, fx);
    const choice = join(fx.home, "claude-choice");
    const launch = join(fx.root, "launch-env");
    const started = (extra, expected) => {
      run(["run"], 0, { ...mount, ...extra });
      assert.equal(read(launch), expected);
      unlinkSync(launch);
    };
    const refused = (extra, record) => {
      assert.match(run(["run"], 78, { ...mount, ...extra }),
        /not the one trusted in setup/, JSON.stringify([extra, record]));
      assert.ok(!existsSync(launch));
    };
    fx.run(["provision"], pair);
    step("select", "claude-code", "muse");
    step("manual", plan, "muse", museAccount, train, judge);
    // Only this start receives the flag, and agents never see the path.
    started({ KAOIRO_MUSE_TRUST_WORKSPACE: "off" },
      "trust=on judge=1 folder=unset\n");
    // A different string is a different folder. Nothing is normalized.
    for (const other of [
      folder + "/", "/host/Shared folder", "/host/./shared folder",
      "/host/shared", "host/shared folder", "", undefined,
    ]) {
      refused({ KAOIRO_TRIAL_HOST_FOLDER: other });
    }
    // An absent, malformed or older trust answer never trusts.
    for (const record of [
      "claude-code-v2\nmuse-v3\n", "claude-code-v2\nmuse-v3\nmuse-v3-trust\n",
      "claude-code-v2\nmuse-v3\nmuse-v3-trust=\n", `claude-code-v2\nmuse-v3\nmuse-v3-trust= ${folder}\n`,
      `claude-code-v2\nmuse-v3\nmuse-v3-trust:${folder}\n`,
      `claude-code-v2\nmuse-v3\nMuse-v2-trust=${folder}\n`,
      `claude-code-v2\nmuse-v3\nmuse-v3-trust=${folder}/\n`, `claude-code-v2\nmuse-v3-trust=${folder}\n`,
    ]) {
      writeFileSync(choice, record + plan + "\n");
      if (record.includes("\nmuse-v3\n")) refused({}, record);
      else assert.match(run(["run"], 78, mount), /do not cover every engine/);
    }
    // A path that cannot be read never matches a record of that word.
    writeFileSync(choice, "claude-code-v2\nmuse-v3\nmuse-v3-trust=undefined\n");
    refused({ KAOIRO_TRIAL_HOST_FOLDER: undefined });
    // Without Muse, an earlier trust answer does nothing and an inherited
    // flag is turned off, also for a CLI session.
    writeFileSync(choice,
      `claude-code-v2\nmuse-v3\nmuse-v3-trust=${folder}\n${plan}\n`);
    step("select", "claude-code");
    started({ KAOIRO_MUSE_TRUST_WORKSPACE: "on",
      MUSE_DISABLE_APPROVAL_JUDGE: "1" }, "trust=off judge=unset folder=unset\n");
    step("select", "claude-code", "muse");
    const { binary } = cache(fx.root, `muse-1-linux-${process.arch}`,
      ["payload", "bin", "muse"]);
    writeFileSync(binary, `#!/bin/sh
echo "cli trust=\${KAOIRO_MUSE_TRUST_WORKSPACE-unset}" \\
  "judge=\${MUSE_DISABLE_APPROVAL_JUDGE-unset}" >> "$KAOIRO_TRIAL_ROOT/calls"
`);
    run(["cli", "muse", "usage"], 0,
      { KAOIRO_MUSE_TRUST_WORKSPACE: "on", MUSE_DISABLE_APPROVAL_JUDGE: "1" });
    assert.match(calls(), /^cli trust=off judge=unset$/m);
  });

test("Grok starts only with its answer in the record", linux, t => {
  const fx = fixture(t);
  const { run, step, calls } = offer(t, fx);
  const choice = join(fx.home, "claude-choice");
  fx.run(["provision"], pair);
  step("select", "claude-code", "grok");
  step("manual", plan, grokAccount);
  assert.equal(read(choice),
    `claude-code-v2\ngrok-v3\n${plan}\n${grokAccount}\n`);
  run(["run"], 0, mount);
  assert.equal(calls().split(launched).length - 1, 1);
  writeFileSync(choice, `claude-code-v2\n${plan}\n${grokAccount}\n`);
  assert.match(run(["run"], 78, mount), /do not cover every engine/);
  for (const lines of [[], [grokAccount, grokKey], [grokKey, grokKey],
    ["grok-method-key-v3"], ["grok-method-"], [grokKey + " "]]) {
    writeFileSync(choice,
      ["claude-code-v2", "grok-v3", plan, ...lines, ""].join("\n"));
    assert.match(run(["run"], 78, mount), /lack a setting you chose/, lines);
  }
  assert.equal(calls().split(launched).length - 1, 1);
});

test("only a start with Grok's key names the key file, and needs it", linux,
  t => {
    const fx = fixture(t);
    const { bin, run, state, step, calls } = offer(t, fx);
    const key = join(fx.home, "grok-api-key");
    const launch = join(fx.root, "launch-grok");
    const other = { ...mount, KAOIRO_GROK_API_KEY_FILE: "/other",
      ...Object.fromEntries(outerKeys.map(name => [name, "fake-other"])) };
    const save = (data, fileMode = 0o600) => {
      rmSync(key, { force: true });
      writeFileSync(key, data, { mode: fileMode });
      chmodSync(key, fileMode);
    };
    fx.run(["provision"], pair);
    step("select", "claude-code", "grok");
    step("manual", plan, grokKey);
    save("fake-xai-key-for-tests-only");
    for (const extra of [mount, other]) {
      run(["run"], 0, extra);
      assert.equal(read(launch), `file=${key}\n`);
      unlinkSync(launch);
    }
    // The other commands drop an inherited value: the fake installer refuses
    // it, and the program sees none.
    const { binary } = cache(fx.root, `grok-1-linux-${process.arch}`,
      ["payload", "bin", "grok"]);
    writeFileSync(binary, `#!/bin/sh
${noOuterKey}
echo "cli file=\${KAOIRO_GROK_API_KEY_FILE-unset}" >> "$KAOIRO_TRIAL_ROOT/calls"
`);
    for (const command of [["engines"], ["acquire"], ["cli", "grok"]]) {
      run(command, 0, other);
    }
    assert.match(calls(), /^cli file=unset$/m);
    // Without a usable file neither the check nor the start goes on.
    const outside = join(fx.root, "outside");
    writeFileSync(outside, "fake", { mode: 0o600 });
    const remove = () => rmSync(key, { force: true, recursive: true });
    for (const [why, make, status] of [
      ["missing", () => {}, 78], ["empty", () => save(""), 78],
      ["two lines", () => save("one\ntwo\n"), 78],
      ["too long", () => save("k".repeat(4097)), 78],
      ["open to others", () => save("fake", 0o644), 1],
      ["a link", () => symlinkSync(outside, key), 1],
      ["a directory", () => mkdirSync(key), 1],
    ]) {
      remove();
      make();
      assert.equal(state(["check"]).status, status, why);
      assert.match(run(["run"], status, mount), status === 1
        ? /check owner, type and private permissions/
        : /the xAI API key for Grok is not set up/, why);
      assert.ok(!existsSync(launch), why);
    }
    remove();
    // With the account the file does not matter, and no path is passed on.
    step("manual", plan, grokAccount);
    run(["run"], 0, other);
    assert.equal(read(launch), "file=unset\n");
    unlinkSync(launch);
    // An answer that cannot be read after the check starts nothing.
    const file = join(bin, "state.mjs");
    const marker = "const home = process.env.HOME;\n";
    writeFileSync(file, read(file).replace(marker, marker +
      'if (args[0] === "grok-method") process.exit(0);\n'));
    assert.match(run(["run"], 78, mount), /cannot read the answer/);
    assert.ok(!existsSync(launch));
  });

test("a trust that Muse saved itself changes no start", linux, t => {
  const fx = fixture(t);
  const { run, step } = offer(t, fx);
  const launch = join(fx.root, "launch-env");
  fx.run(["provision"], pair);
  // As measured (issue #1778), Muse saves the trust accepted in its own CLI
  // for its working directory. The fake does so for the mounted folder.
  const { binary } = cache(fx.root, `muse-1-linux-${process.arch}`,
    ["payload", "bin", "muse"]);
  writeFileSync(binary, `#!/bin/sh
mkdir -p "$HOME/.config/muse"
printf '{"schema_version":1,"projects":{"%s":{"decision":"trusted"}}}\\n' \\
  "$PWD" > "$HOME/.config/muse/trust.json"
`);
  const workspace = mount.KAOIRO_TRIAL_WORKSPACE;
  assert.equal(spawnSync(binary, ["--provider", "echo"], {
    cwd: workspace, env: { ...process.env, HOME: fx.home },
  }).status, 0);
  const saved = join(fx.home, ".config", "muse", "trust.json");
  const stamp = () => [read(saved), statSync(saved, { bigint: true }).mtimeNs];
  const before = stamp();
  assert.match(before[0], /"\/dev\/shm":\{"decision":"trusted"\}/);
  step("select", "claude-code", "muse");
  step("manual", plan, "muse", museAccount, train, judge);
  // Another shared folder still stops the start.
  assert.match(run(["run"], 78, { ...mount, KAOIRO_TRIAL_HOST_FOLDER: "/x" }),
    /not the one trusted in setup/);
  assert.ok(!existsSync(launch));
  // Declined trust leaves Muse out: no Muse, no flag.
  step("select", "claude-code");
  step("manual", plan);
  run(["run"], 0, mount);
  assert.equal(read(launch), "trust=off judge=unset folder=unset\n");
  assert.deepEqual(JSON.parse(read(join(fx.home, "runner.effective.json")))
    .capabilities, ["claude-code"]);
  // kaoiro neither reads nor changes it.
  assert.deepEqual(stamp(), before);
});

test("a checked start of Muse follows the recorded answer about its judge",
  linux, async t => {
    // `trusted` stays the answer for Muse only while no other engine asks.
    const { engines } = await import(new URL(
      "../../standalone/runner/engines.mjs", import.meta.url));
    assert.deepEqual(engines.filter(e => e.trust).map(e => e.id), ["muse"]);
    assert.deepEqual(engines.filter(e => e.judge).map(e => e.id),
      ["antigravity"]);
    const fx = fixture(t);
    const { run, state, step, calls } = offer(t, fx);
    const choice = join(fx.home, "claude-choice");
    const launch = join(fx.root, "launch-env");
    const trusted =
      "claude-code-v2\nmuse-v3\n" +
      `muse-v3-trust=${folder}\n${plan}\n${museAccount}\n${train}\n`;
    const inherit = { ...mount, MUSE_DISABLE_APPROVAL_JUDGE: "1" };
    const inherited = [undefined, "1", "0", "yes", ""];
    const query = () => {
      const { status, stdout } = state(["answer", "muse-approval-judge"]);
      return [status, stdout];
    };
    fx.run(["provision"], pair);
    step("select", "claude-code", "muse");
    // Exactly 1 or absent, whatever the start inherited.
    for (const [answer, word, value] of [
      [judge, "disabled", "1"], [judgeOn, "enabled", "unset"],
    ]) {
      step("manual", plan, "muse", museAccount, train, answer);
      assert.deepEqual(query(), [0, word + "\n"]);
      for (const before of inherited) {
        run(["run"], 0, { ...mount, MUSE_DISABLE_APPROVAL_JUDGE: before });
        assert.equal(read(launch), `trust=on judge=${value} folder=unset\n`,
          answer + " " + before);
        unlinkSync(launch);
      }
    }
    // Any record but one with a single known line starts nothing.
    const old = "muse-approval-judge-disabled-v2";
    for (const lines of [
      [], [old], [judge, judgeOn], [judge, judge], [judgeOn, judgeOn],
      [judge, old], [judgeOn, old], [judgeOn, "muse-approval-judge-"],
      [judgeOn, "muse-approval-judge-enabled-v5"], [judge + "=1"],
      [judge + " "], [" " + judge], [judgeOn + "\r"],
      ["Muse-approval-judge-enabled-v4"], ["MUSE_DISABLE_APPROVAL_JUDGE=1"],
    ]) {
      writeFileSync(choice, trusted + lines.map(line => line + "\n").join(""));
      assert.match(run(["run"], 78, inherit),
        /lack a setting you chose/, JSON.stringify(lines));
      assert.ok(!existsSync(launch));
      assert.equal(run(["check"], 78), run(["run"], 78, inherit));
      assert.deepEqual(query(), [78, ""], JSON.stringify(lines));
    }
    // Lines of other engines and unknown ones do not matter.
    writeFileSync(choice, trusted + `other\n${dn}\n${judgeOn}\n`);
    run(["run"], 0, inherit);
    assert.equal(read(launch), "trust=on judge=unset folder=unset\n");
    unlinkSync(launch);
    // A different folder stops the start before anything is set.
    writeFileSync(choice, trusted + judge + "\n");
    assert.match(run(["run"], 78, { ...inherit, KAOIRO_TRIAL_HOST_FOLDER: "/x" }),
      /not the one trusted in setup/);
    assert.ok(!existsSync(launch));
    // Without Muse, no earlier line and no inherited value does anything.
    step("select", "claude-code");
    for (const line of [judge, judgeOn, old]) {
      writeFileSync(choice, trusted + line + "\n");
      assert.deepEqual(query(), [0, "unselected\n"]);
      run(["run"], 0, inherit);
      assert.equal(read(launch), "trust=off judge=unset folder=unset\n");
      unlinkSync(launch);
    }
    // Other commands never pass an inherited value on: the fake install
    // step refuses it, and the CLI reports what it received.
    step("select", "claude-code", "muse");
    step("manual", plan, "muse", museAccount, train, judge);
    run(["engines"], 0, inherit);
    run(["acquire"], 0, inherit);
    const { binary } = cache(fx.root, `muse-1-linux-${process.arch}`,
      ["payload", "bin", "muse"]);
    writeFileSync(binary, `#!/bin/sh
echo "cli judge=\${MUSE_DISABLE_APPROVAL_JUDGE-unset}" \\
  >> "$KAOIRO_TRIAL_ROOT/calls"
`);
    run(["cli", "muse", "usage"], 0, inherit);
    assert.match(calls(), /^cli judge=unset$/m);
  });

// Without the variable Muse can turn the mode on by itself, and it ignores
// every value but 0 and 1 (measured with the pinned version, issue #1873).
test("every start of Muse passes the recorded answer about training on",
  linux, t => {
    const fx = fixture(t);
    const { bin, run, state, step, calls } = offer(t, fx);
    const choice = join(fx.home, "claude-choice");
    const launch = join(fx.root, "launch-training");
    const query = () => {
      const { status, stdout } = state(["answer", "muse-contributor-mode"]);
      return [status, stdout];
    };
    const inherited = [undefined, "1", "0", "on", ""];
    fx.run(["provision"], pair);
    step("select", "muse");
    for (const [line, word, value] of [
      [train, "off", "0"], [trainOn, "on", "1"],
    ]) {
      step("manual", "muse", museAccount, line, judge);
      assert.deepEqual(query(), [0, word + "\n"]);
      for (const before of inherited) {
        run(["run"], 0, { ...mount, MUSE_CONTRIBUTOR_MODE: before });
        assert.equal(read(launch), `training=${value}\n`, line + before);
        unlinkSync(launch);
      }
    }
    const trusted =
      `muse-v3\nmuse-v3-trust=${folder}\n${museAccount}\n${judge}\n`;
    for (const lines of [
      [], [train, trainOn], [train, train], ["muse-contributor-mode-off-v1"],
      ["muse-contributor-mode-"], [train + " "], ["MUSE_CONTRIBUTOR_MODE=0"],
    ]) {
      writeFileSync(choice, trusted + lines.map(l => l + "\n").join(""));
      assert.match(run(["run"], 78, { ...mount, MUSE_CONTRIBUTOR_MODE: "0" }),
        /lack a setting you chose/, JSON.stringify(lines));
      assert.deepEqual(query(), [78, ""]);
    }
    // With an API key it is off, also when a line says otherwise: the mode
    // belongs to the subscription (issue #1872).
    for (const line of [train, trainOn]) {
      writeFileSync(choice, trusted.replace(museAccount, museKey) + line + "\n");
      assert.deepEqual(query(), [0, "off\n"]);
      run(["run"], 0, { ...mount, MUSE_CONTRIBUTOR_MODE: "1" });
      assert.equal(read(launch), "training=0\n", line);
      unlinkSync(launch);
    }
    // An answer that cannot be read after the check starts nothing either.
    step("manual", "muse", museAccount, train, judge);
    const file = join(bin, "state.mjs");
    const source = read(file);
    const marker = "const home = process.env.HOME;\n";
    for (const code of ["process.exit(1);", "process.exit(0);",
      'console.log("0"); process.exit(0);']) {
      writeFileSync(file, source.replace(marker, marker +
        `if (args[0] === "muse-contributor-mode") { ${code} }\n`));
      run(["run"], code === "process.exit(1);" ? 1 : 78, mount);
    }
    writeFileSync(file, source);
    assert.ok(!existsSync(launch));
    // Without Muse, and in every other command, nothing is passed on.
    step("select", "codex");
    step("manual", codexPlan);
    run(["run"], 0, { ...mount, MUSE_CONTRIBUTOR_MODE: "1" });
    assert.equal(read(launch), "training=unset\n");
    const { binary } = cache(fx.root, `muse-1-linux-${process.arch}`,
      ["payload", "bin", "muse"]);
    writeFileSync(binary, `#!/bin/sh
echo "cli training=\${MUSE_CONTRIBUTOR_MODE-unset}" \
  >> "$KAOIRO_TRIAL_ROOT/calls"
`);
    run(["cli", "muse", "usage"], 0, { MUSE_CONTRIBUTOR_MODE: "1" });
    assert.match(calls(), /^cli training=unset$/m);
  });

test("only the name of a question asks for an answer", t => {
  const fx = fixture(t);
  const { state, step } = offer(t, fx);
  fx.run(["provision"], pair);
  step("select", "muse");
  step("manual", "muse", museAccount, train, judge);
  // An object of JavaScript has names like these two from the start.
  for (const args of [
    [], ["constructor"], ["__proto__"], ["muse"], ["muse-approval-judge-"],
    ["muse-approval-judge", "muse-approval-judge"],
  ]) {
    const result = state(["answer", ...args]);
    assert.deepEqual([result.status, result.stdout], [78, ""],
      JSON.stringify(args));
    assert.match(result.stderr, /expected the name of a question/);
  }
});

test("Claude Code starts only with one recorded way to sign in", linux, t => {
  const fx = fixture(t);
  const { run, state, step, calls } = offer(t, fx);
  const choice = join(fx.home, "claude-choice");
  const byConsole = "claude-code-method-console-v2";
  const query = () => {
    const { status, stdout } = state(["answer", "claude-code-method"]);
    return [status, stdout];
  };
  fx.run(["provision"], pair);
  step("select", "claude-code");
  for (const [line, word] of [[plan, "plan"], [byConsole, "console"]]) {
    step("manual", line);
    assert.equal(read(choice), `claude-code-v2\n${line}\n`);
    assert.deepEqual(query(), [0, word + "\n"]);
    run(["run"], 0, mount);
  }
  const launches = calls().split(launched).length;
  for (const lines of [
    [], [plan, byConsole], [plan, plan], ["claude-code-method-plan-v0"],
    ["claude-code-method-plan"], [plan + " "], ["claude-code-method-"],
  ]) {
    assert.equal(state(["manual", ...lines]).status, 78);
    writeFileSync(choice, ["claude-code-v2", ...lines, ""].join("\n"));
    assert.match(run(["run"], 78, mount), /lack a setting you chose/,
      JSON.stringify(lines));
    assert.deepEqual(query(), [78, ""]);
  }
  assert.equal(calls().split(launched).length, launches);
});

// Only the text about the pay-as-you-go choice of these four changed, so
// nobody else is asked again (issue #2203).
test("only an earlier pay-as-you-go answer needs setup again", linux, t => {
  const fx = fixture(t);
  const { run, state, step, calls } = offer(t, fx);
  const choice = join(fx.home, "claude-choice");
  const launches = () => calls().split(launched).length - 1;
  const starts = (why, wanted) => {
    const before = launches();
    const { status } = state(["check"]);
    assert.equal(status, wanted, why);
    const said = run(["run"], wanted, mount);
    if (wanted) assert.match(said, /lack a setting you chose/, why);
    assert.equal(launches() - before, wanted ? 0 : 1, why);
  };
  const earlier = { "claude-code": "claude-code-method-console-v1",
    codex: "codex-method-key-v1", grok: "grok-method-key-v1",
    muse: "muse-method-key-v1" };
  const more = { muse: ["muse", train, judge] };
  fx.run(["provision"], pair);
  for (const [id, line] of Object.entries(earlier)) {
    step("select", id);
    step("manual", methods[id], ...(more[id] ?? []));
    starts(id + ", plan or account", 0);
    writeFileSync(choice, read(choice).replace(methods[id], line));
    starts(line, 78);
  }
  // A Gemini key alone, then with one earlier line of another engine.
  writeFileSync(join(fx.home, keyName), "fake-key", { mode: 0o600 });
  step("select", "antigravity");
  step("key-set");
  step("manual", dn, keyRecord);
  starts("a Gemini key", 0);
  const all = [...installed, ...acquired];
  step("select", ...all);
  step("manual", ...used(all), ...more.muse, dn, keyRecord);
  starts("a Gemini key, the others by plan or account", 0);
  writeFileSync(choice, read(choice).replace(grokAccount, earlier.grok));
  starts("the same with an earlier xAI key", 78);
});

// The texts changed after these versions, so every user accepts again.
test("a record of an earlier trial version needs setup again", linux, t => {
  const fx = fixture(t);
  const { run, state, step, calls } = offer(t, fx);
  const choice = join(fx.home, "claude-choice");
  fx.run(["provision"], pair);
  const all = ["claude-code", "codex", "antigravity", "grok", "muse"];
  for (const [ids, record] of [
    [["claude-code"], ["manual"]],
    [["claude-code", "codex"], ["manual", "codex"]],
    ...["enabled", "disabled"].map(word => [all, [
      "manual", "codex", "antigravity", "grok", "muse",
      "muse-trust=" + folder, "antigravity-dn-consent-v1",
      `muse-approval-judge-${word}-v2`, "antigravity-personal-sign-in"]]),
    // The one before the API keys (issues #1870 and #1872).
    [all, ["claude-code-v2", "codex-v2", "antigravity-v2", "grok-v2",
      "muse-v2", "muse-v2-trust=" + folder, dn, plan,
      "muse-contributor-mode-off-v1", "muse-approval-judge-enabled-v3",
      "antigravity-personal-sign-in"]],
  ]) {
    step("select", ...ids);
    if (ids === all) step("account-set");
    writeFileSync(choice, record.join("\n") + "\n", { mode: 0o600 });
    assert.equal(state(["check"]).status, 78, record.join());
    assert.match(run(["run"], 78, mount), /do not cover every engine/);
  }
  assert.doesNotMatch(calls(), /launch/);
  // The new record of the same choice starts.
  step("manual", ...used(all), "muse", train, judge, dn, accountRecord);
  run(["run"], 0, mount);
});

test("a start stops when the answer about Muse's judge cannot be read",
  linux, t => {
    const fx = fixture(t);
    const { bin, run, step } = offer(t, fx);
    const choice = join(fx.home, "claude-choice");
    const launch = join(fx.root, "launch-env");
    const file = join(bin, "state.mjs");
    const source = read(file);
    const marker = "const home = process.env.HOME;\n";
    assert.equal(source.split(marker).length, 2);
    // Each fault hits only the query, after the start's check passed.
    const fault = code => writeFileSync(file, source.replace(marker,
      `${marker}if (args[0] === "muse-approval-judge") { ${code} }\n`));
    const print = (text, status) =>
      `process.stdout.write(${JSON.stringify(text)}); process.exit(${status});`;
    fx.run(["provision"], pair);
    step("select", "claude-code", "muse");
    for (const answer of [judge, judgeOn]) {
      for (const [code, status, reason] of [
        [print("", 1), 1, /^/], [print("enabled\n", 1), 1, /^/],
        ["process.kill(process.pid, 'SIGKILL');", 137, /^/],
        ["rmSync(join(home, 'claude-choice'));", 78, /setup is incomplete/],
        [print("", 0), 78, /cannot read the answer/],
        [print("1\n", 0), 78, /cannot read the answer/],
        [print("enabled\ndisabled\n", 0), 78, /cannot read the answer/],
      ]) {
        step("manual", plan, "muse", museAccount, train, answer);
        fault(code);
        assert.match(run(["run"], status, mount), reason, code);
        assert.ok(!existsSync(launch), code);
        assert.equal(existsSync(choice), !code.startsWith("rmSync"));
      }
      // The same start without a fault reaches the runner.
      writeFileSync(file, source);
      step("manual", plan, "muse", museAccount, train, answer);
      run(["run"], 0, mount);
      assert.ok(existsSync(launch));
      unlinkSync(launch);
    }
  });

test("only a checked start with Antigravity's setting accepted sets its flag",
  linux, t => {
    const fx = fixture(t);
    const { run, step, state } = offer(t, fx);
    const choice = join(fx.home, "claude-choice");
    const launch = join(fx.root, "launch-dn");
    const started = (extra, expected) => {
      run(["run"], 0, { ...mount, ...extra });
      assert.equal(read(launch), expected);
      unlinkSync(launch);
    };
    fx.run(["provision"], pair);
    step("select", "claude-code", "antigravity");
    step("account-set");
    step("manual", plan, dn, accountRecord);
    assert.equal(state(["judged", "antigravity"]).status, 0);
    // Exactly 1, whatever the start inherited.
    for (const value of [undefined, "1", "0", "yes", ""]) {
      started({ KAOIRO_TRIAL_ANTIGRAVITY_DN: value }, "dn=1\n");
    }
    // Without the exact line nothing starts, and the step says no.
    const base =
      `claude-code-v2\nantigravity-v2\n${plan}\n${accountRecord}\n`;
    for (const record of [
      base, base + dn + " \n", base + " " + dn + "\n", base + dn + "\r\n",
      base + "antigravity-dn-consent-v1\n",
      base + "antigravity-dn-consent-v3\n",
      base + "KAOIRO_TRIAL_ANTIGRAVITY_DN=1\n",
    ]) {
      writeFileSync(choice, record);
      assert.match(run(["run"], 78,
        { ...mount, KAOIRO_TRIAL_ANTIGRAVITY_DN: "1" }),
      /lack a setting you chose/, JSON.stringify(record));
      assert.ok(!existsSync(launch));
      assert.equal(state(["judged", "antigravity"]).status, 1);
    }
    // Without Antigravity, its line and an inherited flag set nothing.
    writeFileSync(choice, base + dn + "\n");
    step("select", "claude-code");
    started({ KAOIRO_TRIAL_ANTIGRAVITY_DN: "1" }, "dn=unset\n");
    assert.equal(state(["judged", "antigravity"]).status, 1);
    // Only one selected engine with a setting is asked about.
    for (const args of [["judged"], ["judged", "claude-code"],
      ["judged", "antigravity", "antigravity"]]) {
      assert.equal(state(args).status, 1, JSON.stringify(args));
    }
  });

// The other tests run copies of the files in this directory, not those in the
// image.
test("the image copies every module of the runner and its messages", () => {
  const source = dirname(entry);
  const copied = read(join(source, "Dockerfile")).replaceAll("\\\n", " ")
    .split("\n").filter(line => line.startsWith("COPY "))
    .flatMap(line => line.trim().split(/\s+/).slice(1, -1))
    .filter(name => name.endsWith(".mjs"));
  const modules = ["", "messages/"].flatMap(directory =>
    readdirSync(join(source, directory))
      .filter(name => name.endsWith(".mjs")).map(name => directory + name));
  assert.ok(modules.includes("wizard.mjs"));
  assert.ok(modules.includes("messages/en.mjs"));
  assert.deepEqual(copied.sort(), modules.sort());
});

const i18n = new URL("../../standalone/runner/i18n.mjs", import.meta.url);
const enSource = new URL("../../standalone/runner/messages/en.mjs",
  import.meta.url);
test("the wizard's language follows KAOIRO_LANG only", async () => {
  const { resolveLang } = await import(i18n);
  for (const [value, expected] of [
    [undefined, "en"], ["", "en"], ["en", "en"], ["fr", "en"],
    ["ja", "ja"], ["ja_JP.UTF-8", "ja"],
  ]) {
    const variables = value === undefined ? {} : { KAOIRO_LANG: value };
    assert.equal(resolveLang({ ...variables, LANG: "ja_JP.UTF-8" }),
      expected, String(value));
  }
});

test("a missing Japanese message falls back to English", async () => {
  const { tables, translator } = await import(i18n);
  const { useSignIn: _, ...partial } = tables.ja;
  assert.equal(translator(partial)("useSignIn"), tables.en.useSignIn);
  assert.equal(translator(tables.ja)("useSignIn"), tables.ja.useSignIn);
  assert.throws(() => translator(tables.ja)("noSuchMessage"),
    /missing message: noSuchMessage/);
});

test("the Japanese catalog has every English message", async () => {
  const { tables } = await import(i18n);
  const missing = Object.keys(tables.en)
    .filter(key => !Object.hasOwn(tables.ja, key));
  assert.deepEqual(missing, []);
});

test("catalog values are non-empty and free of backslashes", async () => {
  const { tables } = await import(i18n);
  for (const [language, table] of Object.entries(tables)) {
    for (const [key, value] of Object.entries(table)) {
      // These two look up what they say about the engine.
      const engine = { change: ["codex", "account", true], unsure: ["codex"] };
      const text = typeof value === "function"
        ? value(...engine[key] ??
          Array.from({ length: value.length }, (_, i) => `x${i}`))
        : value;
      assert.equal(typeof text, "string", `${language}.${key}`);
      assert.ok(text.length > 0, `${language}.${key}`);
      assert.ok(!text.includes("\\"), `${language}.${key}`);
    }
  }
});

test("the wizard shows the runtime filter's own unavailable text", () => {
  // An equal literal would pass a string comparison, so read the binding.
  const source = readFileSync(enSource, "utf8");
  assert.match(source,
    /^import \{ unavailable \} from "\.\.\/engines\.mjs";$/m);
  assert.match(source, /^ {2}engineUnavailable: unavailable,$/m);
  assert.ok(!source.includes("not supported in this version"));
});

// Antigravity's Gemini API key (issue #1781). The values are synthetic.
const keyName = "antigravity-gemini-api-key";
const fakeKey = "fake-gemini-key-for-tests-only";

function keyFixture(t) {
  const fx = fixture(t);
  const offered = offer(t, fx);
  fx.run(["provision"], pair);
  const key = join(fx.home, keyName);
  const choice = join(fx.home, "claude-choice");
  const save = (data = fakeKey, fileMode = 0o600) => {
    rmSync(key, { force: true });
    writeFileSync(key, data, { mode: fileMode });
    chmodSync(key, fileMode);
  };
  const configFile = () => JSON.parse(read(fx.config));
  return { ...fx, ...offered, key, choice, save, configFile };
}

test("key mode needs its own record, the matching path and a usable key",
  linux, t => {
    const { run, step, state, key, choice, save, configFile, config } =
      keyFixture(t);
    step("select", "claude-code", "antigravity");
    // Without a configured method nothing is recorded or started.
    assert.equal(state(["manual", plan, dn]).status, 78);
    assert.equal(state(["manual", plan, dn, keyRecord]).status, 78);
    assert.ok(!existsSync(choice));
    save();
    step("key-set");
    assert.deepEqual(configFile().antigravity,
      { auth: "gemini-api-key", api_key_file: key });
    // Key mode with the generic record alone never completes.
    writeFileSync(choice, `claude-code-v2\nantigravity-v2\n${dn}\n${plan}\n`, { mode: 0o600 });
    assert.match(run(["check"], 78), /Gemini API key for Antigravity/);
    assert.match(run(["run"], 78, mount), /Gemini API key/);
    step("key-done");
    assert.equal(read(choice), `claude-code-v2\nantigravity-v2\n${dn}\n${plan}\n${keyRecord}\n`);
    run(["check"]);
    run(["run"], 0, mount);
    // A forged record, another path, or an unusable key cannot pass.
    const complete = configFile();
    for (const [name, change, status] of [
      ["missing record", () => writeFileSync(choice,
        `claude-code-v2\nantigravity-v2\n${dn}\n${plan}\n`), 78],
      ["other path", () => writeFileSync(config, JSON.stringify({
        ...complete, antigravity: { ...complete.antigravity,
          api_key_file: key + "2" } })), 78],
      ["missing key", () => rmSync(key), 78],
      ["blank key", () => save(" \n"), 78],
      ["two lines", () => save("one\ntwo"), 78],
      ["NUL", () => save("one\0two"), 78],
      ["too long", () => save("k".repeat(4097)), 78],
      ["group-readable", () => save(fakeKey, 0o640), 1],
      ["directory", () => { rmSync(key); mkdirSync(key, { mode: 0o700 }); },
        1],
      ["link", () => { save(); renameSync(key, key + ".real");
        symlinkSync(key + ".real", key); }, 1],
      ["second link", () => { save(); linkSync(key, key + ".hard"); }, 1],
    ]) {
      // Start each case from the completed state.
      rmSync(key, { recursive: true, force: true });
      rmSync(key + ".real", { force: true });
      rmSync(key + ".hard", { force: true });
      save();
      writeFileSync(choice, `claude-code-v2\nantigravity-v2\n${dn}\n${plan}\n${keyRecord}\n`,
        { mode: 0o600 });
      writeFileSync(config, JSON.stringify(complete));
      run(["check"]);
      change();
      assert.equal(state(["check"]).status, status, name);
    }
    // The key itself never reaches any output.
    for (const args of [["check"], ["key-set"], ["key-done"]]) {
      const result = state(args);
      assert.ok(!(result.stdout + result.stderr).includes(fakeKey));
    }
  });

test("a start refuses the earlier line of one question whose text changed",
  linux, t => {
    // Everything else of the setup is complete, so no other line can be the
    // reason (issue #2153).
    const { exec, run, step, choice, save } = keyFixture(t);
    const training = /lack a setting you chose/;
    save();
    for (const [engine, configure, lines, line, earlier, reason] of [
      ["antigravity", "key-set", [dn, keyRecord], keyRecord,
        "antigravity-gemini-api-key", /Gemini API key for Antigravity/],
      ["antigravity", "account-set", [dn, accountRecord], accountRecord,
        "antigravity-personal-sign-in", /how to sign in to Antigravity/],
      ["muse", undefined, ["muse", museAccount, train, judge], train,
        "muse-contributor-mode-off-v2", training],
      ["muse", undefined, ["muse", museAccount, trainOn, judge], trainOn,
        "muse-contributor-mode-on-v2", training],
      ["muse", undefined, ["muse", museKey, train, judge], train,
        "muse-contributor-mode-off-v2", training],
    ]) {
      step("select", engine);
      if (configure) step(configure);
      step("manual", ...lines);
      const complete = read(choice);
      run(["run"], 0, mount);
      const old = complete.replace(line + "\n", earlier + "\n");
      assert.notEqual(old, complete);
      writeFileSync(choice, old);
      // Each of the two refuses it by itself.
      for (const command of ["check", "run"]) {
        const { status, stderr } = exec([command], mount);
        const name = [command, ...lines, "with", earlier].join(" ");
        assert.equal(status, 78, name);
        assert.match(stderr, reason, name);
      }
      writeFileSync(choice, complete);
      run(["run"], 0, mount);
    }
  });

test("a start needs the one record that matches the configured method",
  linux, t => {
    const { run, step, state, key, choice, save, configFile, config, calls } =
      keyFixture(t);
    step("select", "claude-code", "antigravity");
    // The saved key stays usable throughout: it must never stand in.
    save();
    step("key-set");
    const byKey = configFile();
    step("account-set");
    const byAccount = configFile();
    assert.deepEqual(byAccount.antigravity, { auth: "personal-sign-in" });
    const auth = value => ({ ...byAccount, antigravity: value });
    const base = ["claude-code-v2", "antigravity-v2", dn, plan];
    const put = (configured, records) => {
      writeFileSync(config, JSON.stringify(configured));
      writeFileSync(choice, [...base, ...records].map(l => l + "\n").join(""),
        { mode: 0o600 });
    };
    const both = [accountRecord, keyRecord];
    for (const [name, configured, records, ok] of [
      ["account", byAccount, [accountRecord], true],
      ["key", byKey, [keyRecord], true],
      ["account without a record", byAccount, [], false],
      ["account with the key's record", byAccount, [keyRecord], false],
      ["account with both", byAccount, both, false],
      ["account that still names a key file", { ...byAccount, antigravity:
        { ...byAccount.antigravity, api_key_file: key } }, [accountRecord],
      false],
      ["key with the account's record", byKey, [accountRecord], false],
      ["key with both", byKey, both, false],
      ["no method", auth(undefined), [accountRecord], false],
      ["no auth", auth({ sandbox: "read-only" }), [accountRecord], false],
      ["null", auth(null), [accountRecord], false],
      ["a method the trial lacks", auth({ auth: "google-cloud-adc" }),
        [accountRecord], false],
      ["near the account's record", byAccount, [accountRecord + "-v2"], false],
    ]) {
      put(configured, records);
      const before = calls().split(launched).length;
      const err = run(["run"], ok ? 0 : 78, mount);
      assert.equal(calls().split(launched).length - before, ok ? 1 : 0, name);
      if (!ok) assert.match(err, /is not set up\. Repeat setup/, name);
      assert.equal(state(["check"]).status, ok ? 0 : 78, name);
    }
    // Setup records only the configured method, once.
    for (const [configured, good, wrong] of [
      [byAccount, accountRecord, keyRecord], [byKey, keyRecord, accountRecord],
    ]) {
      put(configured, []);
      const before = read(choice);
      for (const args of [[], [wrong], both, [good, good]]) {
        const result = state(["manual", plan, dn, ...args]);
        assert.equal(result.status, 78, JSON.stringify(args));
        assert.match(result.stderr, /method that Antigravity is configured/);
        assert.equal(read(choice), before);
      }
      step("manual", plan, dn, good);
      assert.equal(read(choice), [...base, good].join("\n") + "\n");
    }
    // Setup checks the key file again before it records key mode.
    save(" ");
    assert.equal(state(["manual", plan, dn, keyRecord]).status, 78);
    // Without Antigravity neither line is accepted, and none is needed.
    step("select", "claude-code");
    assert.equal(state(["manual", plan, accountRecord]).status, 78);
    step("manual", plan);
    run(["run"], 0, mount);
  });

test("key steps change only the key record and the two key fields", t => {
  const { step, state, key, choice, save, configFile, config } =
    keyFixture(t);
  step("select", "claude-code", "antigravity", "grok", "muse");
  const others = ["claude-code-v2", "antigravity-v2", "grok-v3", "muse-v3",
    "muse-v3-trust=" + folder];
  const before = { ...configFile(), codex: { auth_mode: "api" },
    antigravity: { sandbox: "read-only" } };
  writeFileSync(config, JSON.stringify(before));
  writeFileSync(choice, others.map(line => line + "\n").join(""),
    { mode: 0o600 });
  // Nothing to set without a usable key, and nothing changes.
  assert.equal(state(["key-set"]).status, 78);
  assert.equal(state(["key-done"]).status, 78);
  assert.deepEqual(configFile(), before);
  save();
  step("key-set");
  assert.deepEqual(configFile(), { ...before, antigravity: {
    sandbox: "read-only", auth: "gemini-api-key", api_key_file: key } });
  // The key is checked again just before the record that completes it.
  save(" ");
  assert.equal(state(["key-done"]).status, 78);
  assert.equal(read(choice), others.join("\n") + "\n");
  save();
  step("key-done");
  assert.equal(read(choice), [...others, keyRecord].join("\n") + "\n");
  step("key-done");
  assert.equal(read(choice), [...others, keyRecord].join("\n") + "\n");
  step("key-clear");
  assert.deepEqual(configFile(), before);
  assert.equal(read(choice), others.join("\n") + "\n");
  assert.equal(read(key), fakeKey);
  step("key-set");
  step("key-done");
  // An unexpected file stops removal before anything changes.
  chmodSync(key, 0o644);
  const kept = [read(choice), read(config)];
  assert.equal(state(["key-remove"]).status, 78);
  assert.deepEqual([read(choice), read(config)], kept);
  assert.ok(existsSync(key));
  chmodSync(key, 0o600);
  step("key-remove");
  assert.ok(!existsSync(key));
  assert.deepEqual(configFile(), before);
  assert.equal(read(choice), others.join("\n") + "\n");
  // Removing again, or clearing without a record, changes nothing else.
  step("key-remove");
  rmSync(choice);
  step("key-clear");
  assert.ok(!existsSync(choice));
  // Without the antigravity block nothing is added.
  writeFileSync(config, JSON.stringify({ ...before, antigravity: undefined }));
  step("key-clear");
  assert.equal(configFile().antigravity, undefined);
  assert.equal(mode(config), 0o600);
});

// A process that holds the trial lock, as a runner or a setup would.
function holdLock(t, home) {
  const holder = spawnSync("sh", ["-c",
    `exec 9>>"$1"; flock -n 9 || exit 3; (sleep 60 <&- >&- 2>&- &
     echo $!)`, "lock", join(home, "trial.lock")],
  { encoding: "utf8" });
  assert.equal(holder.status, 0, holder.stderr);
  const pid = Number(holder.stdout.trim());
  assert.ok(pid > 0);
  const release = () => {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  };
  t.after(release);
  return release;
}

const lockFree = home => spawnSync("flock", ["-n", join(home, "trial.lock"),
  "true"]).status === 0;

test("a held trial lock stops the runner, engines, setup and a key change",
  linux, t => {
    const { run, step, home, choice, save, calls } = keyFixture(t);
    step("select", "claude-code", "antigravity");
    save();
    step("key-set");
    step("manual", plan, dn, keyRecord);
    run(["run"], 0, mount);
    const files = () => readdirSync(home).sort().map(name => {
      const path = join(home, name);
      return [name, lstatSync(path).isFile() ? read(path) : "dir"];
    });
    const release = holdLock(t, home);
    const before = [files(), calls()];
    for (const args of [["run"], ["engines"], ["wizard"], ["antigravity-key"]]) {
      const err = run(args, 75, mount);
      assert.match(err, /another setup, key change or runner/, args[0]);
      assert.deepEqual([files(), calls()], before, args[0]);
    }
    assert.equal(read(choice), `claude-code-v2\nantigravity-v2\n${dn}\n${plan}\n${keyRecord}\n`);
    // A killed holder leaves nothing that blocks the next start.
    release();
    for (let i = 0; i < 100 && !lockFree(home); i += 1) {
      spawnSync("sleep", ["0.05"]);
    }
    run(["run"], 0, mount);
    // A lock file that cannot be opened stops before anything starts.
    rmSync(join(home, "trial.lock"));
    mkdirSync(join(home, "trial.lock"));
    const count = calls().length;
    assert.match(run(["run"], 1, mount), /cannot open the trial lock/);
    assert.equal(calls().length, count);
  });

// The shell takes the lock before it reads any state and keeps it until the
// step ends. A fetch that runs meanwhile cannot take it, and the next start can.
test("the engines step holds the trial lock while it fetches", linux, t => {
  const { fx, exec, calls, install, get } = started(t, ["grok"]);
  const result = exec(["engines"], { PROBE_LOCK: "1" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(calls(), install + get("grok") + "lock-free=false\n");
  assert.ok(lockFree(fx.home));
});

// The launch script's background child inherits descriptor 9 from the
// entry's shell. The real runner's engine processes do not: Node passes it
// to no child (issue #1781).
test("a launch script child that inherits the lock keeps it held",
  linux, t => {
    const fx = keyFixture(t);
    const { run, step, home, root } = fx;
    step("select", "claude-code");
    step("manual", plan);
    // The launch script leaves a child behind, as an engine process could.
    const child = join(root, "child.pid");
    writeFileSync(join(root, "current", "deploy", "kaoiro-runner-launch.sh"),
      `#!/bin/sh
sleep 60 <&- >&- 2>&- &
echo $! > "${child}"
`, { mode: 0o755 });
    run(["run"], 0, mount);
    const pid = Number(read(child));
    t.after(() => {
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    });
    assert.ok(!lockFree(home));
    assert.match(run(["wizard"], 75), /another setup/);
    process.kill(pid, "SIGKILL");
    for (let i = 0; i < 100 && !lockFree(home); i += 1) {
      spawnSync("sleep", ["0.05"]);
    }
    assert.ok(lockFree(home));
  });

// The key file's own checks, called directly. The steps above reach most
// of them only after an earlier check, so each is pinned here as well.
const apikey = await import(new URL("../../standalone/runner/apikey.mjs",
  import.meta.url));

test("only one private regular file with a usable line is a key",
  { ...linux, timeout: 30000 }, t => {
    const home = mkdtempSync(join(tmpdir(), "trial-key-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const key = apikey.keyPath(home);
    const bytes = text => Buffer.from(text, "latin1");
    for (const [text, ok] of [[fakeKey, true], ["k".repeat(4096), true],
      ["", false], [" \t", false], ["k".repeat(4097), false],
      ["a\0b", false]]) {
      assert.equal(apikey.acceptable(bytes(text)), ok, JSON.stringify(text));
    }
    assert.equal(apikey.inspect(key), "absent");
    assert.equal(apikey.usable(key), false);
    writeFileSync(key, fakeKey, { mode: 0o600 });
    assert.equal(apikey.inspect(key), "file");
    assert.equal(apikey.usable(key), true);
    // The wrapper's reader drops the CR and LF at either end.
    writeFileSync(key, "\n" + fakeKey + "\r\n");
    assert.equal(apikey.usable(key), true);
    for (const text of [" \n", "a\nb", "a\0b", "k".repeat(4097), ""]) {
      writeFileSync(key, text);
      assert.equal(apikey.usable(key), false, JSON.stringify(text));
    }
    writeFileSync(key, fakeKey);
    chmodSync(key, 0o640);
    assert.equal(apikey.inspect(key), "unsafe");
    assert.equal(apikey.usable(key), false);
    chmodSync(key, 0o600);
    const real = join(home, "real");
    renameSync(key, real);
    symlinkSync(real, key);
    assert.equal(apikey.inspect(key), "unsafe");
    assert.equal(apikey.usable(key), false);
    unlinkSync(key);
    linkSync(real, key);
    assert.equal(apikey.inspect(key), "unsafe");
    assert.equal(apikey.usable(key), false);
    unlinkSync(key);
    // A FIFO neither blocks the check nor counts as a key.
    assert.equal(spawnSync("mkfifo", ["-m", "600", key]).status, 0);
    assert.equal(apikey.inspect(key), "unsafe");
    assert.equal(apikey.usable(key), false);
  });

// Only the owner differs: the file is this user's, but the checks are made
// as if another user ran them. Making a file of another user needs root.
test("a key file of another owner is never used, replaced or removed",
  linux, t => {
    const home = mkdtempSync(join(tmpdir(), "trial-key-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    chmodSync(home, 0o700);
    const key = apikey.keyPath(home);
    writeFileSync(key, fakeKey, { mode: 0o600 });
    assert.equal(apikey.inspect(key), "file");
    assert.equal(apikey.usable(key), true);
    const uid = process.getuid;
    process.getuid = () => uid() + 1;
    try {
      assert.equal(apikey.inspect(key), "unsafe");
      assert.equal(apikey.usable(key), false);
      assert.throws(() => apikey.publish(home, Buffer.from("other")),
        apikey.UnsafeKeyFile);
      assert.throws(() => apikey.remove(home), apikey.UnsafeKeyFile);
    } finally {
      process.getuid = uid;
    }
    assert.equal(read(key), fakeKey);
    assert.deepEqual(readdirSync(home), [basename(key)]);
  });

test("a save replaces the key whole or not at all", linux, t => {
  const home = mkdtempSync(join(tmpdir(), "trial-key-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  chmodSync(home, 0o700);
  const key = apikey.keyPath(home);
  apikey.publish(home, Buffer.from(fakeKey));
  assert.equal(read(key), fakeKey);
  assert.equal(mode(key), 0o600);
  assert.deepEqual(readdirSync(home), [basename(key)]);
  // A failed write removes its temporary file and keeps the saved key.
  assert.throws(() => apikey.publish(home, { length: 1 }));
  assert.equal(read(key), fakeKey);
  assert.deepEqual(readdirSync(home), [basename(key)]);
  assert.deepEqual(apikey.leftovers(home), []);
  writeFileSync(join(home, "." + basename(key) + ".x"), "");
  writeFileSync(join(home, basename(key) + ".x"), "");
  assert.deepEqual(apikey.leftovers(home),
    [join(home, "." + basename(key) + ".x")]);
  // An unexpected file is neither replaced nor removed.
  const real = join(home, "real");
  writeFileSync(real, "other", { mode: 0o600 });
  rmSync(key);
  symlinkSync(real, key);
  assert.throws(() => apikey.publish(home, Buffer.from(fakeKey)),
    apikey.UnsafeKeyFile);
  assert.throws(() => apikey.remove(home), apikey.UnsafeKeyFile);
  assert.equal(read(real), "other");
  assert.ok(lstatSync(key).isSymbolicLink());
  rmSync(key);
  apikey.remove(home);
  apikey.publish(home, Buffer.from(fakeKey));
  apikey.remove(home);
  assert.ok(!existsSync(key));
});
