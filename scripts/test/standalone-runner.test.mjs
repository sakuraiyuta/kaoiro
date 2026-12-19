import "./fixtures/test-isolation.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync,
  mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const entry = fileURLToPath(
  new URL("../../standalone/runner/standalone-runner", import.meta.url),
);
const state = fileURLToPath(
  new URL("../../standalone/runner/state.mjs", import.meta.url),
);
const host = "trial-" + "a".repeat(16);
const token = "1".repeat(64);
const pair = host + "\n" + token + "\n";
const launched = "launch standalone=true\n";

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
test -z "$KAOIRO_RUNNER_ENV$KAOIRO_NODE$KAOIRO_STANDALONE" || exit 2
test "$KAOIRO_RUNNER_CONFIG" = "$HOME/runner.effective.json" || exit 2
echo "$@" >> "$KAOIRO_TRIAL_ROOT/calls"
exit "\${RESULT:-0}"
`, { mode: 0o755 });
  writeFileSync(join(deploy, "kaoiro-runner-launch.sh"), `#!/bin/sh
echo "launch standalone=$KAOIRO_STANDALONE" >> "$KAOIRO_TRIAL_ROOT/calls"
`, { mode: 0o755 });

  function run(args, input = "", status = 0, extra = {}) {
    const result = spawnSync(entry, args, {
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
    const result = spawnSync(process.execPath, [state, ...args], {
      encoding: "utf8", env: { ...process.env, HOME: home },
    });
    return [result.status, result.stderr];
  }
  function complete() {
    assert.deepEqual(step("manual"), [0, ""]);
  }
  return { root, home, env, config, run, calls, step, complete };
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
    });
    assert.equal(err.match(/Muse is not supported/g)?.length, 1);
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
    ["select", "claude-code"], ["cli"], ["cli", "muse"], ["check"]]) {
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
  assert.deepEqual(readdirSync(home).sort(), [
    ".claude", ".claude.json", ".gitconfig", "runner.config.json",
    "runner.effective.json", "runner.env",
  ]);
  for (let i = 0; i < 2; ++i) {
    complete();
    assert.equal(read(choice), "manual\n");
    assert.equal(mode(choice), 0o600);
    const start = run([], "", 0, mount);
    assert.match(start, /billing or destination/);
    assert.doesNotMatch(start, /terminal-only/);
    assert.ok(read(calls).endsWith(launched));
  }
  run(cli, "", 0);
  assert.equal(read(choice), "manual\n");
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
    writeFileSync(other, "manual\n", { mode: 0o600 });
    for (const change of [
      () => writeFileSync(file, "manual\n", { mode: 0o644 }),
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
    ['{"capabilities":["muse"]}', /Muse is not supported/],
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

test("setup steps change only the record and the offered engines", t => {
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
  const answers = { "claude-code": "manual", codex: "codex" };
  run(["provision", "claude-code", "codex"], pair);
  complete();
  assert.equal(read(choice), "manual\ncodex\n");
  assert.match(run([], "", 0, mount), /billing/);
  const { capabilities } = JSON.parse(
    read(join(home, "runner.effective.json")));
  assert.deepEqual(capabilities, Object.keys(answers));
  const launches = () => read(calls).split(launched).length - 1;
  assert.equal(launches(), 1);
  for (const missing of capabilities) {
    // Without Codex this is also the record of an earlier trial version.
    writeFileSync(choice, capabilities.filter(id => id !== missing)
      .map(id => answers[id] + "\n").join(""));
    assert.match(run([], "", 78, mount), /do not cover every engine/);
    assert.equal(launches(), 1, missing);
  }
  // An answer for an engine that is no longer selected does no harm.
  writeFileSync(choice, "manual\ncodex\n");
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

const i18n = new URL("../../standalone/runner/i18n.mjs", import.meta.url);
const enSource = new URL("../../standalone/runner/messages/en.mjs",
  import.meta.url);
// The Japanese consent texts await the operator's approval. Remove a name
// only together with the Japanese screen comparison in the wizard test.
const pendingApproval = [
  "consentHeader", "consentSharedTitle", "consentSharedText",
  "consentNetworkTitle", "consentNetworkText", "consentQuestion",
  "codexTerms", "codexQuestion", "manualTerms", "manualQuestion",
];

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

test("unapproved Japanese consents are not in the catalog", async () => {
  const { tables } = await import(i18n);
  assert.equal(new Set(pendingApproval).size, 10);
  for (const key of pendingApproval) {
    assert.ok(Object.hasOwn(tables.en, key), key);
    assert.ok(!Object.hasOwn(tables.ja, key), key);
  }
  const missing = Object.keys(tables.en)
    .filter(key => !Object.hasOwn(tables.ja, key));
  assert.deepEqual(missing.sort(), [...pendingApproval].sort());
});

test("catalog values are non-empty and free of backslashes", async () => {
  const { tables } = await import(i18n);
  for (const [language, table] of Object.entries(tables)) {
    for (const [key, value] of Object.entries(table)) {
      const text = typeof value === "function"
        ? value(...Array.from({ length: value.length }, (_, i) => `x${i}`))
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

test("the unapproved preamble is not shown", async () => {
  // The preamble awaits the operator's approval in both languages. Add it
  // to the catalogs, and the wizard's say, only with the approved bytes.
  const { tables } = await import(i18n);
  for (const [language, table] of Object.entries(tables)) {
    assert.ok(!Object.hasOwn(table, "preamble"), language);
  }
  const wizard = readFileSync(
    new URL("../../standalone/runner/wizard.mjs", import.meta.url), "utf8");
  for (const heading of [
    "What kaoiro does and does not do", "kaoiro がすること、しないこと",
  ]) {
    assert.ok(!wizard.includes(heading), heading);
  }
});
