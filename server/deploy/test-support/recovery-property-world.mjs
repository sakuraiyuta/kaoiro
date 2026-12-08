import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PHASE } from "../kaoiro-deploy-phase.mjs";
import { newTransactionId } from "../kaoiro-deploy-transaction.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../..");
const OLD_IMAGE = `sha256:${"0".repeat(63)}1`;
const OLD_CONTAINER = "c".repeat(64);
const PHASES = Object.values(PHASE);
const TERMINAL = new Set([PHASE.DONE, PHASE.ROLLED_BACK]);
const rank = (phase) => PHASES.indexOf(phase);

function git(dir, ...args) {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
}

// The record's values only need to satisfy requireTaggedIdentity's shape
// (build-identity.mjs); they name no real repository or release.
function tagLanding(dir, revision, number) {
  const version = `2026.10.20.${number}`;
  const record = { schema: 1, kind: "landing", repository_id: 1343265983, revision,
    branch: "develop", version, original_run_id: number, created_at: "2026-10-20T00:00:00Z" };
  execFileSync("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.com", "tag", "-a",
    `v${version}`, revision, "-m", JSON.stringify(record)]);
  git(dir, "update-ref", `refs/tags/identity/landing/${revision}`, git(dir, "rev-parse", `refs/tags/v${version}`));
}

// The rendered commands name `<repo>/server/deploy/kaoiro-server-deploy.mjs`,
// so the fixture checkout carries the code under test, as a real one does.
function copyCode(dest) {
  for (const [from, to, filter] of [
    ["server/deploy", "server/deploy", (n) => n.endsWith(".mjs") || n === "package.json"],
    ["scripts", "scripts", (n) => n.endsWith(".mjs")],
    ["runner/deploy", "runner/deploy", (n) => n.endsWith(".mjs")],
  ]) {
    mkdirSync(join(dest, to), { recursive: true });
    for (const name of readdirSync(join(repoRoot, from))) {
      if (filter(name)) copyFileSync(join(repoRoot, from, name), join(dest, to, name));
    }
  }
}

function digestDir(dir) {
  const hash = createHash("sha256");
  for (const name of readdirSync(dir).sort()) hash.update(`${name}\0${readFileSync(join(dir, name))}\0`);
  return hash.digest("hex");
}

function makeWorld(t, { fleet = { schema: 1, hosts: [], wrappers: [] }, overrideMount = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "kaoiro-recovery-prop-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source");
  mkdirSync(join(source, "server"), { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", source]);
  git(source, "config", "user.email", "test@example.com");
  git(source, "config", "user.name", "Test");
  writeFileSync(join(source, "server", "docker-compose.yaml"), "# fixture\n");
  // As in the real repository, the release authority descriptor is ignored.
  writeFileSync(join(source, ".gitignore"), readFileSync(join(repoRoot, ".gitignore")));
  copyCode(source);
  git(source, "add", "-A");
  git(source, "commit", "-q", "-m", "old");
  const oldSha = git(source, "rev-parse", "HEAD");
  tagLanding(source, oldSha, 1);
  const bare = join(root, "bare.git");
  const work = join(root, "work");
  // --no-local: a local-path clone hardlinks or copies objects/ as files and
  // races with a concurrent writer there (git refuses a hardlink whose source
  // changed); the regular transport reads complete objects only.
  execFileSync("git", ["clone", "--bare", "--no-local", "-q", source, bare]);
  execFileSync("git", ["clone", "--no-local", "-q", bare, work]);
  if (overrideMount) writeFileSync(join(work, "server", "docker-compose.override.yaml"), JSON.stringify({
    services: { kaoiro: { volumes: [{ type: "bind", source: "/srv/overlay", target: "/overlay", read_only: true }] } },
  }));
  writeFileSync(join(source, "README"), "target\n");
  git(source, "add", "README");
  git(source, "commit", "-q", "-m", "target");
  const target = git(source, "rev-parse", "HEAD");
  tagLanding(source, target, 2);
  // Fetched into the bare repo rather than pushed, so no push hook runs.
  git(bare, "fetch", "-q", source, "main:main", "refs/tags/*:refs/tags/*");

  const binDir = join(root, "bin");
  mkdirSync(binDir);
  const docker = join(binDir, "docker");
  const curl = join(binDir, "curl");
  // Outside test/: `node --test` would otherwise run the fakes as test files.
  copyFileSync(join(here, "../test-support/stateful-docker.mjs"), docker);
  copyFileSync(join(here, "../test-support/stateful-curl.mjs"), curl);
  chmodSync(docker, 0o755);
  chmodSync(curl, 0o755);

  const volumeDir = join(root, "volume");
  mkdirSync(volumeDir);
  writeFileSync(join(volumeDir, "users.dets"), "ledger\n");
  const statePath = join(root, "docker-state.json");
  writeFileSync(statePath, JSON.stringify({
    images: { [OLD_IMAGE]: { revision: oldSha, formats: ["legacy-calver", "landing-calver-v1"] } },
    tags: { "kaoiro-server:latest": OLD_IMAGE },
    containers: [{ id: OLD_CONTAINER, name: "kaoiro-c1", image: OLD_IMAGE, status: "running", exitCode: 0,
      restartCount: 0, service: "kaoiro" }],
    volume: { name: "kaoiro_kaoiro-state", dir: volumeDir },
    fleet,
    overrideMount,
    targetRevision: target,
    faults: [],
    counters: {},
    nextId: 16,
    calls: [],
  }));
  writeFileSync(curl + ".state", statePath, { mode: 0o600 });
  const backupRoot = join(root, "backup");
  const config = join(root, "deploy.json");
  writeFileSync(config, JSON.stringify({
    allow_docker_override: true,
    backup_root: backupRoot,
    health_url: "http://fake-server.invalid/api/health",
    expected_clean_stop_exit_code: 0,
    expected_clean_stop_oom_killed: false,
    health_poll_interval_ms: 1,
    health_poll_timeout_ms: 300,
    stability_window_ms: 1,
  }), { mode: 0o600 });
  const env = { ...process.env, KAOIRO_DEPLOY_DOCKER_BIN: docker, KAOIRO_DEPLOY_CURL_BIN: curl, FAKE_DOCKER_STATE: statePath };
  const cli = join(work, "server/deploy/kaoiro-server-deploy.mjs");

  const world = {
    root, work, config, oldSha, target, volumeDir, backupRoot, cli,
    state: () => JSON.parse(readFileSync(statePath, "utf8")),
    edit(fn) {
      const s = world.state();
      fn(s);
      writeFileSync(statePath, JSON.stringify(s));
    },
    // Replacing the fault list also resets the per-fault call counters.
    faults: (list) => world.edit((s) => { s.faults = list; s.counters = {}; }),
    exec(argv) {
      const [program, ...rest] = argv;
      const r = spawnSync(program === "node" ? process.execPath : program, rest, { env, encoding: "utf8" });
      return { status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr };
    },
    compose: (...args) => spawnSync(process.execPath, [docker, "compose", ...args], { cwd: join(work, "server"), env, encoding: "utf8" }),
    cliRun: (command, ...args) => world.exec(["node", cli, command, "--repo", work, "--config", config, ...args]),
    update: (...args) => world.cliRun("update", "--target", target, ...args),
    txId() {
      const ids = existsSync(backupRoot) ? readdirSync(backupRoot).filter((n) => !n.startsWith(".")) : [];
      assert.equal(ids.length, 1, `expected one transaction, found ${ids.join(",")}`);
      return ids[0];
    },
    journal: () => JSON.parse(readFileSync(join(backupRoot, world.txId(), "journal.json"), "utf8")),
    locks: () => (existsSync(backupRoot) ? readdirSync(backupRoot).filter((n) => n.startsWith(".lock.")) : []),
    calls: () => world.state().calls.length,
    latest: () => world.state().tags["kaoiro-server:latest"],
    serviceContainer: () => world.state().containers.find((c) => c.service === "kaoiro"),
  };
  return world;
}

function tokenize(text) {
  const words = [];
  const re = /'((?:[^']|'\\'')*)'|(\S+)/g;
  let m;
  while ((m = re.exec(text)) !== null) words.push(m[1] !== undefined ? m[1].replace(/'\\''/g, "'") : m[2]);
  return words;
}

/** Commands printed on `next:` lines: argv plus the optional flags offered. */
function parseNext(text) {
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("next: ")) continue;
    const body = line.slice(6);
    const cut = body.search(/ \(/);
    const argv = tokenize(cut === -1 ? body : body.slice(0, cut));
    const optional = [...body.matchAll(/(?:add |; )(--[a-z-]+) when /g)].map((m) => m[1]);
    out.push({ argv, optional, command: argv[2] });
  }
  return out;
}

function statusRecovery(world) {
  const r = world.cliRun("status");
  assert.equal(r.status, 0, r.stderr);
  const tx = JSON.parse(r.stdout).unfinishedTransaction;
  return tx === null ? [] : tx.recovery.filter((l) => l.argv !== null)
    .map((l) => ({ argv: l.argv, optional: l.optional.map((o) => o.flag), command: l.command }));
}

/** After a killed run: the next invocation must be refused by the lock and
 *  name `status`; the owner check is trivially true here (the run is dead),
 *  so the test removes the lock as the runbook says and reads `status`. */
function recoverFromKill(world, args) {
  const again = world.cliRun(...args);
  assert.notEqual(again.status, 0);
  const held = /^note: deploy lock (\S+) is held: /m.exec(again.stderr);
  assert.ok(held, `lock refusal expected, got: ${again.stderr}`);
  const status = parseNext(again.stderr).find((c) => c.command === "status");
  assert.ok(status, again.stderr);
  rmdirSync(held[1]);
  // The printed status command, run as printed (it must carry --config).
  const r = world.exec(status.argv);
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.deepEqual(report.locks, []);
  return report.unfinishedTransaction.recovery.filter((l) => l.argv !== null)
    .map((l) => ({ argv: l.argv, optional: l.optional.map((o) => o.flag), command: l.command }));
}

/** Executes printed commands, preferring `prefer`, until a terminal phase.
 *  Progress is a strict increase of the phase rank; a run that leaves the
 *  phase unchanged is reported as no progress. `exec` is injectable so the
 *  checker itself can be tested against a CLI that does nothing. */
function followHints(world, candidates, prefer, { exec = world.exec, maxSteps = 4 } = {}) {
  const steps = [];
  let current = candidates;
  for (let step = 0; step < maxSteps; step++) {
    const choice = current.find((c) => c.command === prefer) ?? current[0];
    assert.ok(choice, `no printed command at phase ${world.journal().phase}`);
    const argv = [...choice.argv];
    if (choice.optional.includes("--maintenance-approved")) argv.push("--maintenance-approved");
    const before = world.journal().phase;
    let r = exec(argv);
    // The operator's attestation, offered as an optional flag: with no live
    // server to ask, the fleet is stopped (the model has no other node).
    if (/explicit --fleet-stopped is required/.test(r.stderr) && choice.optional.includes("--fleet-stopped")) {
      argv.push("--fleet-stopped");
      r = exec(argv);
    }
    const after = world.journal().phase;
    steps.push({ argv, before, after, status: r.status });
    if (TERMINAL.has(after)) return { phase: after, steps };
    assert.ok(rank(after) > rank(before), `no progress: ${before} -> ${after} after ${argv.join(" ")}\n${r.stderr}`);
    current = parseNext(r.stderr);
  }
  assert.fail(`no terminal phase within ${maxSteps} steps: ${JSON.stringify(steps)}`);
}

function assertAgrees(world, printed) {
  const fromStatus = statusRecovery(world).map((c) => c.argv.join(" ")).sort();
  assert.deepEqual(printed.map((c) => c.argv.join(" ")).sort(), fromStatus);
}

// Transaction ids have one-second resolution; a fresh update in the same
// second as the closed one would reuse its id, so wait only in that case.
function waitPastId(closed) {
  while (newTransactionId() === closed) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}

function assertNextUpdateAdmitted(world, refusedBy = null) {
  waitPastId(world.txId());
  const r = world.update();
  if (refusedBy !== null) {
    assert.match(r.stderr, refusedBy);
    assert.doesNotMatch(r.stderr, /is unfinished/);
    return;
  }
  assert.equal(r.status, 64, r.stderr);
  assert.match(r.stderr, /requires --maintenance-approved/);
}

function assertNonDestructive(world, volumeBefore) {
  assert.equal(digestDir(world.volumeDir), volumeBefore, "non-destructive rollback must not write the volume");
  assert.equal(world.latest(), OLD_IMAGE);
  const c = world.serviceContainer();
  assert.deepEqual([c.id, c.image, c.status], [OLD_CONTAINER, OLD_IMAGE, "running"]);
}

function assertDestructive(world, preDeploy) {
  assert.equal(digestDir(world.volumeDir), preDeploy, "destructive rollback must restore the pre-deploy contents");
  assert.equal(world.latest(), OLD_IMAGE);
  const c = world.serviceContainer();
  assert.deepEqual([c.image, c.status], [OLD_IMAGE, "running"]);
}

const UPDATE_APPROVED = ["--maintenance-approved"];

export {
  repoRoot,
  OLD_IMAGE,
  PHASES,
  digestDir,
  makeWorld,
  parseNext,
  statusRecovery,
  recoverFromKill,
  followHints,
  assertAgrees,
  assertNextUpdateAdmitted,
  assertNonDestructive,
  assertDestructive,
  UPDATE_APPROVED,
};
