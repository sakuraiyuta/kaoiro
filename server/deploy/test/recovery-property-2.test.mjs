import "../../../scripts/test/fixtures/test-isolation.mjs";
import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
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
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { loadConfig } from "../kaoiro-deploy-config.mjs";
import { PHASE } from "../kaoiro-deploy-phase.mjs";
import { DeployError, runRollback } from "../kaoiro-server-deploy.mjs";
import {
  repoRoot,
  OLD_IMAGE,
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
} from "../test-support/recovery-property-world.mjs";

// A failure after `compose build` moved `latest`, whose own restore also
// fails: the residue a later rollback or resume must cope with.
const LATEST_LEFT_ON_TARGET = [
  { match: "^tag kaoiro-server:latest kaoiro-server:", kind: "fail" },
  { match: "^tag sha256:\\S+ kaoiro-server:latest", kind: "fail" },
];

test("recovery property: build_prepared after a persistence-path probe failure resumes to done", (t) => {
  const world = makeWorld(t);
  world.faults([{ match: "PersistencePaths\\.beam", kind: "fail" }]);
  const r = world.update();
  assert.equal(world.journal().phase, PHASE.BUILD_PREPARED, r.stderr);
  assert.equal(world.latest(), OLD_IMAGE);
  const candidates = parseNext(r.stderr);
  assertAgrees(world, candidates);
  world.faults([]);
  assert.equal(followHints(world, candidates, "update").phase, PHASE.DONE);
});

test("recovery property: done is closed by an explicit destructive rollback", (t) => {
  const world = makeWorld(t);
  const preDeploy = digestDir(world.volumeDir);
  const r = world.update(...UPDATE_APPROVED);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(world.volumeDir, "written-by-target.txt")));
  const id = world.txId();
  const done = world.cliRun("rollback", "--transaction", id, "--confirm-restore");
  assert.equal(done.status, 0, done.stderr);
  assert.equal(world.journal().phase, PHASE.ROLLED_BACK);
  assertDestructive(world, preDeploy);
  assertNextUpdateAdmitted(world);
});

for (const change of ["container", "image", "target", "rollback-tag", "recovery-plan"]) {
  test(`recovery property: old_image_saved resume refuses a changed ${change} before any Docker mutation`, (t) => {
    const world = makeWorld(t);
    world.faults(LATEST_LEFT_ON_TARGET);
    world.update();
    assert.equal(world.journal().phase, PHASE.OLD_IMAGE_SAVED);
    assert.notEqual(world.latest(), OLD_IMAGE);
    world.edit((s) => {
      s.faults = [];
      s.counters = {};
      // The recorded container still exists under another name, so only the
      // id comparison can tell that a different container now serves.
      if (change === "container") {
        s.containers.push({ ...s.containers[0], id: "d".repeat(64), status: "running" });
        Object.assign(s.containers[0], { name: "kaoiro-old", status: "exited", service: "detached" });
      }
      if (change === "image") s.containers[0].image = `sha256:${"0".repeat(63)}2`;
      if (change === "rollback-tag") s.tags[`kaoiro-server:rollback-${world.oldSha}`] = `sha256:${"0".repeat(63)}2`;
    });
    if (change === "recovery-plan") {
      const file = join(world.backupRoot, world.txId(), "recovery-compose.yaml");
      writeFileSync(file, `${readFileSync(file, "utf8")}# edited\n`);
    }
    const before = world.state().calls.length;
    const target = change === "target" ? world.oldSha : world.target;
    const r = world.cliRun("update", "--transaction", world.txId(), "--target", target, ...UPDATE_APPROVED);
    assert.notEqual(r.status, 0);
    if (change === "container") assert.match(r.stderr, /not the recorded c{64}/);
    const calls = world.state().calls.slice(before);
    assert.deepEqual(calls.filter((c) => /^(tag|start|stop|compose (build|stop|up))/.test(c)), [], r.stderr);
    assert.equal(world.journal().phase, PHASE.OLD_IMAGE_SAVED);
  });
}

test("recovery property: update --transaction on a commit-half phase is refused before any Docker call or phase change", (t) => {
  const world = makeWorld(t);
  world.faults([{ match: "^compose stop", kind: "kill-before" }]);
  world.update(...UPDATE_APPROVED);
  rmdirSync(join(world.backupRoot, world.locks()[0]));
  const journalBytes = readFileSync(join(world.backupRoot, world.txId(), "journal.json"));
  const before = world.state().calls.length;
  const r = world.cliRun("update", "--transaction", world.txId(), "--target", world.target, ...UPDATE_APPROVED);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /cannot be resumed by update \(phase: stopping\)/);
  assert.deepEqual(world.state().calls.slice(before), []);
  assert.deepEqual(readFileSync(join(world.backupRoot, world.txId(), "journal.json")), journalBytes);
});

test("recovery property: a legacy journal without the container id starts the named container only on the old image", (t) => {
  for (const reused of [false, true]) {
    const world = makeWorld(t);
    world.faults(LATEST_LEFT_ON_TARGET);
    world.update();
    assert.notEqual(world.latest(), OLD_IMAGE);
    world.faults([]);
    const path = join(world.backupRoot, world.txId(), "journal.json");
    const journal = JSON.parse(readFileSync(path, "utf8"));
    delete journal.history.find((e) => e.phase === PHASE.OLD_IMAGE_SAVED).observation.old_container_id;
    writeFileSync(path, JSON.stringify(journal));
    if (reused) world.edit((s) => { s.containers[0].image = `sha256:${"0".repeat(63)}2`; s.containers[0].status = "exited"; });
    const r = world.cliRun("rollback", "--transaction", world.txId(), "--confirm-restore");
    if (reused) {
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /not the recorded old image/);
      assert.equal(world.serviceContainer().status, "exited");
      assert.equal(world.latest(), OLD_IMAGE, "a refused rollback still restores latest");
    } else {
      assert.equal(r.status, 0, r.stderr);
      assert.equal(world.journal().phase, PHASE.ROLLED_BACK);
      assertNextUpdateAdmitted(world);
    }
  }
});

// Rollback-chain rows refuse: they must render the runbook note
// and no command, from the failing run and from `status` alike.
const DEFERRED = [
  { name: "forensic archive fails", phase: PHASE.ROLLBACK_STOPPED,
    fault: { match: "tar czf /backup/rollback-forensic.tar.gz", kind: "fail" } },
  { name: "wipe partly done", phase: PHASE.ROLLBACK_RESTORING,
    fault: { match: "find /data -mindepth 1 -maxdepth 1 -exec rm", kind: "partial" } },
  { name: "old image never reports healthy after compose up", phase: PHASE.ROLLBACK_RESTORED, healthFailsForOld: true },
];
for (const recipe of DEFERRED) {
  test(`recovery property: ${recipe.phase} (${recipe.name}) renders the manual recovery note and no command`, (t) => {
    const world = makeWorld(t);
    assert.equal(world.update(...UPDATE_APPROVED).status, 0);
    world.edit((s) => {
      s.faults = recipe.fault ? [recipe.fault] : [];
      s.counters = {};
      if (recipe.healthFailsForOld) s.healthFailRevision = world.oldSha;
    });
    const id = world.txId();
    const r = world.cliRun("rollback", "--transaction", id, "--confirm-restore");
    assert.notEqual(r.status, 0);
    if (r.signal === "SIGKILL") rmdirSync(join(world.backupRoot, world.locks()[0]));
    assert.equal(world.journal().phase, recipe.phase);
    assert.deepEqual(statusRecovery(world), []);
    const again = world.cliRun("rollback", "--transaction", id, "--confirm-restore");
    assert.notEqual(again.status, 0);
    assert.match(again.stderr, /4\.4 \(3a\)/);
    assert.deepEqual(parseNext(again.stderr), []);
  });
}

test("recovery property checker: a printed command that changes nothing is reported as no progress", (t) => {
  const world = makeWorld(t);
  world.faults([{ match: "^compose build", kind: "fail" }]);
  const r = world.update();
  assert.throws(() => followHints(world, parseNext(r.stderr), "rollback", { exec: () => ({ status: 0, stderr: "" }) }),
    /no progress/);
});

test("recovery property: a non-destructive rollback refuses when the recorded container was replaced, even under the same name", (t) => {
  const world = makeWorld(t);
  world.faults(LATEST_LEFT_ON_TARGET);
  world.update();
  assert.notEqual(world.latest(), OLD_IMAGE);
  world.faults([]);
  world.edit((s) => { s.containers[0].id = "d".repeat(64); s.containers[0].status = "exited"; });
  const before = world.state().calls.length;
  const r = world.cliRun("rollback", "--transaction", world.txId(), "--confirm-restore");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /cannot read the image of container c{64}/);
  assert.deepEqual(world.state().calls.slice(before).filter((c) => /^start /.test(c)), []);
  assert.equal(world.serviceContainer().status, "exited");
  assert.equal(world.latest(), OLD_IMAGE, "a refused rollback still restores latest");
});

for (const point of ["^tag sha256:\\S+ kaoiro-server:latest", "^start "]) {
  test(`recovery property: a non-destructive rollback killed at ${point} is completed by the rerun status prints`, (t) => {
    const world = makeWorld(t);
    world.faults([{ match: "^tag kaoiro-server:latest kaoiro-server:", kind: "fail" }]);
    world.update();
    assert.equal(world.journal().phase, PHASE.OLD_IMAGE_SAVED);
    world.faults([{ match: point, kind: "kill-after" }]);
    const args = ["rollback", "--transaction", world.txId(), "--confirm-restore"];
    assert.equal(world.cliRun(...args).signal, "SIGKILL");
    assert.equal(world.journal().phase, PHASE.OLD_IMAGE_SAVED);
    world.faults([]);
    const volumeBefore = digestDir(world.volumeDir);
    assert.equal(followHints(world, recoverFromKill(world, args), "rollback").phase, PHASE.ROLLED_BACK);
    assertNonDestructive(world, volumeBefore);
    assertNextUpdateAdmitted(world);
  });
}

for (const overrideMount of [false, true]) {
  test(`recovery property: issue 681 admitted forward, override=${overrideMount}`, t => {
    const world = makeWorld(t, { overrideMount });
    const result = world.update(...UPDATE_APPROVED);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(world.journal().phase, PHASE.DONE);
    assert.equal(world.state().images[world.serviceContainer().image].revision, world.target);
    if (overrideMount) {
      const manifest = JSON.parse(readFileSync(join(world.backupRoot, world.txId(), "manifest.json"), "utf8"));
      for (const plan of [manifest.recovery_plan, manifest.target_plan]) {
        assert.ok(plan.identity.service_mounts.some(mount => mount.type === "bind" && mount.source === "/srv/overlay"));
      }
      rmSync(join(world.work, "server", "docker-compose.override.yaml"));
      const rollback = world.cliRun("rollback", "--transaction", world.txId(), "--confirm-restore");
      assert.equal(rollback.status, 0, rollback.stderr);
      assert.equal(world.journal().phase, PHASE.ROLLED_BACK);
    }
    assertNextUpdateAdmitted(world);
  });
}

for (const mode of ["yml", "both", "directory"]) {
  test(`recovery property: stateful Compose discovery fixture ${mode}`, t => {
    const world = makeWorld(t, { overrideMount: true });
    const path = join(world.work, "server", "docker-compose.override.yml");
    if (mode === "directory") mkdirSync(path);
    else writeFileSync(path, JSON.stringify({ services: { kaoiro: { volumes: [{ type: "bind", source: "/srv/preferred", target: "/overlay" }] } } }));
    if (mode === "yml") rmSync(join(world.work, "server", "docker-compose.override.yaml"));
    const result = world.compose("config", "--format", "json");
    if (mode === "directory") {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /EISDIR/);
    } else {
      assert.equal(result.status, 0, result.stderr);
      const mounts = JSON.parse(result.stdout).services.kaoiro.volumes;
      assert.ok(mounts.some(mount => mount.source === "/srv/preferred"));
      assert.ok(!mounts.some(mount => mount.source === "/srv/overlay"));
    }
  });
}


test("recovery property: ordinary rollback killed after start retains its lock and printed recovery completes", (t) => {
  const world = makeWorld(t);
  world.faults([{ match: "^compose build", kind: "fail" }]);
  world.update();
  assert.equal(world.journal().phase, PHASE.OLD_IMAGE_SAVED);
  world.faults([{ match: "^start ", kind: "kill-after" }]);
  const id = world.txId();
  const rollback = () => world.cliRun("rollback", "--transaction", id, "--confirm-restore");
  assert.equal(rollback().signal, "SIGKILL");
  assert.equal(world.locks().length, 1);
  world.faults([]);
  const refused = rollback();
  const held = /^note: deploy lock (\S+) is held: /m.exec(refused.stderr);
  assert.ok(held, refused.stderr);
  assert.notEqual(refused.status, 0);
  rmdirSync(held[1]);
  const status = parseNext(refused.stderr).find(command => command.command === "status");
  assert.ok(status, refused.stderr);
  const report = world.exec(status.argv);
  assert.equal(report.status, 0, report.stderr);
  assert.deepEqual(JSON.parse(report.stdout).locks, []);
  const next = JSON.parse(report.stdout).unfinishedTransaction.recovery.filter(line => line.argv !== null)
    .map(line => ({ ...line, optional: line.optional.map(option => option.flag) }));
  const result = followHints(world, next, "rollback");
  assert.equal(result.phase, PHASE.ROLLED_BACK);
  assert.deepEqual(world.locks(), []);
  assert.equal(world.serviceContainer().status, "running");
});

test("recovery property: ordinary resume executes its printed repo config target and transaction", (t) => {
  const world = makeWorld(t);
  world.faults([{ match: "^compose build", kind: "fail" }]);
  const failed = world.update();
  assert.notEqual(failed.status, 0);
  assert.equal(world.journal().phase, PHASE.OLD_IMAGE_SAVED);
  const printed = parseNext(failed.stderr).find(command => command.command === "update");
  assert.ok(printed, failed.stderr);
  assertAgrees(world, parseNext(failed.stderr));
  for (const [flag, value] of [["--repo", world.work], ["--config", world.config], ["--target", world.target], ["--transaction", world.txId()]]) {
    assert.equal(printed.argv[printed.argv.indexOf(flag) + 1], value);
  }
  assert.equal(printed.argv.some(value => /^--(?:release-|skip-release)/.test(value)), false);
  world.faults([]);
  const result = followHints(world, [printed], "update");
  assert.equal(result.phase, PHASE.DONE);
  assert.notEqual(world.serviceContainer().image, OLD_IMAGE);
  assert.deepEqual(world.locks(), []);
});

test("actual CLI journals remain discoverable by the pinned pre-P3 reader without Git history", async (t) => {
  const fixture = new URL("../test-support/pre-p3-reader/", import.meta.url);
  const provenance = JSON.parse(readFileSync(new URL("provenance.json", fixture), "utf8"));
  assert.equal(provenance.commit, "3dd4551c2b483932e09f47523157fb1749842685");
  assert.equal(provenance.files.length, 8);
  for (const { file, sha256 } of provenance.files) {
    assert.equal(createHash("sha256").update(readFileSync(new URL(file, fixture))).digest("hex"), sha256, file);
  }
  const old = await import(new URL("kaoiro-deploy-journal.mjs", fixture));
  const transaction = await import(new URL("kaoiro-deploy-transaction.mjs", fixture));
  const world = makeWorld(t);
  world.faults([{ match: "^compose build", kind: "fail" }]);
  const failed = world.update();
  assert.notEqual(failed.status, 0);
  const dir = join(world.backupRoot, world.txId()), journal = world.journal();
  assert.equal(journal.invocation.release_authority, null);
  assert.equal(Object.hasOwn(journal, "release_context"), false);
  assert.equal(Object.hasOwn(journal, "release_reconciliation"), false);
  assert.equal(old.isValidJournalShape(journal), true);
  assert.deepEqual(old.readJournal(dir), journal);
  assert.equal(transaction.findUnfinishedTransaction(world.backupRoot).id, world.txId());
});


test("retired server flags refuse before Docker or journal mutation with or without a descriptor", (t) => {
  const world = makeWorld(t), descriptor = join(world.work, "server/.kaoiro-release-authority.json");
  for (const present of [false, true]) {
    if (present) writeFileSync(descriptor, "not JSON");
    for (const flag of ["--release-authority", "--release-attempt", "--release-plan-sha256", "--skip-release-reconciliation", "--skip-reason"]) {
      const before = world.calls();
      const result = world.update(flag, "retired");
      assert.equal(result.status, 64, result.stderr);
      assert.ok(result.stderr.includes(`unknown argument: ${flag}`), result.stderr);
      assert.equal(world.calls(), before);
      assert.equal(existsSync(world.backupRoot), false);
    }
  }
});

test("legacy server descriptors and history are inert on every entrance", (t) => {
  const world = makeWorld(t), server = join(world.work, "server");
  const descriptor = join(server, ".kaoiro-release-authority.json");
  const legacy = join(world.root, "legacy");
  mkdirSync(legacy);
  const old = join(legacy, "attempt.json"), lock = join(legacy, ".lock.server");
  writeFileSync(old, "unfinished legacy bytes\n");
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), "retained owner bytes\n");
  const marker = join(world.root, "exporter-called"), exporter = join(world.root, "bin/exporter.mjs");
  writeFileSync(exporter, `import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(marker)},'called');process.exit(1);`);
  const commands = [["build", "--target", world.target, "--dry-run"], ["start", "--dry-run"], ["update", "--target", world.target, "--dry-run"], ["rollback", "--dry-run"], ["status"]];
  const runEntrance = args => {
    world.edit(state => { state.containers.find(container => container.service === "kaoiro").status = args[0] === "start" ? "exited" : "running"; });
    return world.cliRun(...args);
  };
  const baseline = commands.map(runEntrance);
  for (const index of [0, 1, 2, 4]) assert.equal(baseline[index].status, 0, baseline[index].stderr);
  const decision = stdout => {
    if (!stdout) return stdout;
    const value = JSON.parse(stdout);
    // Free disk space varies while sibling suites create owned fixtures.
    if (value.capacity) {
      assert.ok(value.capacity.free_bytes > value.capacity.threshold_bytes);
      delete value.capacity.free_bytes;
    }
    return value;
  };
  // Parent 0o755 and node_major 22 match the shape measured against the
  // retired reader in issue #757. Today's check only lstat()s the path.
  for (const kind of ["invalid", "directory", "dangling", "exporter"]) {
    if (kind === "exporter") chmodSync(server, 0o755);
    if (kind === "directory") mkdirSync(descriptor);
    else if (kind === "dangling") symlinkSync(join(legacy, "missing"), descriptor);
    else writeFileSync(descriptor, kind === "invalid" ? "not JSON" : JSON.stringify({
      schema: 1, install_root: server, transport: "local", recording_hostname: hostname(), root: legacy,
      tool_sha256: "a".repeat(64), exporter_path: exporter, node_path: process.execPath, node_major: 22,
    }), { mode: 0o600 });
    for (const [i, args] of commands.entries()) {
      const result = runEntrance(args);
      assert.equal(result.status, baseline[i].status, result.stderr);
      assert.deepEqual(decision(result.stdout), decision(baseline[i].stdout));
      assert.equal(result.stderr.split("kaoiro: enrollment is retired; legacy release descriptor ignored").length - 1, 1);
      assert.equal(existsSync(marker), false);
      assert.equal(readFileSync(old, "utf8"), "unfinished legacy bytes\n");
      assert.equal(readFileSync(join(lock, "owner"), "utf8"), "retained owner bytes\n");
    }
    rmSync(descriptor, { recursive: true, force: true });
  }
});

for (const kind of ["invalid", "directory", "dangling"]) test(`ordinary server update and rollback ignore a ${kind} legacy descriptor`, (t) => {
  const world = makeWorld(t), descriptor = join(world.work, "server/.kaoiro-release-authority.json");
  if (kind === "directory") mkdirSync(descriptor);
  else if (kind === "dangling") symlinkSync(join(world.root, "missing-descriptor"), descriptor);
  else writeFileSync(descriptor, "not JSON");
  const before = digestDir(world.volumeDir);
  const updated = world.update(...UPDATE_APPROVED);
  assert.equal(updated.status, 0, updated.stderr);
  assert.equal(world.journal().phase, PHASE.DONE);
  assert.equal(updated.stderr.split("enrollment is retired; legacy release descriptor ignored").length - 1, 1);
  const rolledBack = world.cliRun("rollback", "--transaction", world.txId(), "--confirm-restore");
  assert.equal(rolledBack.status, 0, rolledBack.stderr);
  assert.equal(rolledBack.stderr.split("enrollment is retired; legacy release descriptor ignored").length - 1, 1);
  assert.equal(world.journal().phase, PHASE.ROLLED_BACK);
  assertDestructive(world, before);
  assert.deepEqual(world.locks(), []);
});

test("a descriptor metadata failure warns without restoring server admission", (t) => {
  const world = makeWorld(t), preload = join(world.root, "metadata-failure.mjs");
  writeFileSync(preload, `import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';const original=fs.lstatSync;fs.lstatSync=(path,...args)=>{if(String(path).endsWith('/.kaoiro-release-authority.json')){const e=new Error('fixture denied');e.code='EACCES';throw e}return original(path,...args)};syncBuiltinESMExports();`);
  const result = world.exec(["node", "--import", preload, world.cli, "status", "--repo", world.work, "--config", world.config]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr.trim(), "kaoiro: enrollment is retired; legacy release descriptor ignored");
  assert.equal(Object.hasOwn(JSON.parse(result.stdout), "lockAuthorityError"), false);
});

test("a descriptor metadata failure warns without blocking server build dry-run", (t) => {
  const world = makeWorld(t), preload = join(world.root, "metadata-failure.mjs"), marker = join(world.root, "metadata-denied");
  writeFileSync(preload, `import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';const original=fs.lstatSync;fs.lstatSync=(path,...args)=>{if(String(path).endsWith('/.kaoiro-release-authority.json')){fs.appendFileSync(${JSON.stringify(marker)},'EACCES\\n');const e=new Error('fixture denied');e.code='EACCES';throw e}return original(path,...args)};syncBuiltinESMExports();`);
  const result = world.exec(["node", "--import", preload, world.cli, "build", "--target", world.target, "--dry-run", "--repo", world.work, "--config", world.config]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(marker, "utf8"), "EACCES\n");
  assert.equal(result.stderr.trim(), "kaoiro: enrollment is retired; legacy release descriptor ignored");
  assert.equal(JSON.parse(result.stdout).dryRun, true);
  assert.equal(existsSync(world.backupRoot), false);
});

test("old retired metadata is ignored by actual printed resume while retained fields still bind", (t) => {
  const world = makeWorld(t);
  world.faults([{ match: "^compose build", kind: "fail" }]);
  world.update();
  const path = join(world.backupRoot, world.txId(), "journal.json"), journal = world.journal();
  journal.invocation.release_authority = { invalid: "old metadata" };
  journal.release_context = "invalid old metadata";
  journal.release_reconciliation = { invalid: true };
  writeFileSync(path, JSON.stringify(journal));
  const next = statusRecovery(world);
  assert.equal(next.some(line => line.argv.some(value => /^--(?:release-|skip-release)/.test(value))), false);
  world.faults([]);
  const result = followHints(world, next, "update");
  assert.equal(result.phase, PHASE.DONE);
  assert.equal(world.journal().release_context, journal.release_context);
  assert.deepEqual(world.journal().invocation.release_authority, journal.invocation.release_authority);
});

function buildSwappedArchiveBytes(archivePath, content = "SWAPPED\n") {
  const stage = mkdtempSync(join(tmpdir(), "kaoiro-swap-archive-"));
  try {
    const rootDir = join(stage, "root");
    mkdirSync(rootDir);
    execFileSync("tar", ["xzf", archivePath, "-C", rootDir]);
    const payloadPath = join(rootDir, "users.dets");
    const mode = statSync(payloadPath).mode & 0o777;
    writeFileSync(payloadPath, content);
    chmodSync(payloadPath, mode);
    const outPath = join(stage, "swapped.tar.gz");
    execFileSync("tar", ["czf", outPath, "-C", rootDir, "."]);
    return readFileSync(outPath);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function setupDestructiveDoneWorld(t) {
  const world = makeWorld(t);
  const preDeploy = digestDir(world.volumeDir);
  const update = world.update(...UPDATE_APPROVED);
  assert.equal(update.status, 0, update.stderr);
  assert.ok(existsSync(join(world.volumeDir, "written-by-target.txt")));
  const txId = world.txId();
  const txDir = join(world.backupRoot, txId);
  const manifest = JSON.parse(readFileSync(join(txDir, "manifest.json"), "utf8"));
  return { world, preDeploy, txId, txDir, archivePath: manifest.archive.path, manifest };
}

function destructiveCounts(world, fromIndex = 0) {
  const calls = world.state().calls.slice(fromIndex);
  return {
    stop: calls.filter((c) => c.startsWith("stop -t 30 ")).length,
    forensic: calls.filter((c) => c.includes("rollback-forensic.tar.gz")).length,
    wipe: calls.filter((c) => c.includes("find /data -mindepth 1 -maxdepth 1 -exec rm")).length,
    sha256sum: calls.filter((c) => /^run .*sha256sum \/backup\/archive\.tar\.gz$/.test(c)).length,
  };
}

function listRestoreStageDirs(txDir) {
  return readdirSync(txDir).filter((name) => name.startsWith(".restore-stage-"));
}

function withWorldEnv(world, fn) {
  const overrides = {
    KAOIRO_DEPLOY_DOCKER_BIN: join(world.root, "bin", "docker"),
    KAOIRO_DEPLOY_CURL_BIN: join(world.root, "bin", "curl"),
    FAKE_DOCKER_STATE: join(world.root, "docker-state.json"),
  };
  const previous = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function runRollbackWithExecHook(world, beforeExec, deps) {
  const original = childProcess.execFileSync;
  childProcess.execFileSync = (file, args, options) => {
    beforeExec(file, args ?? [], options);
    return original(file, args, options);
  };
  syncBuiltinESMExports();
  try {
    return withWorldEnv(world, () =>
      runRollback(
        { repo: world.work, config: world.config, transaction: world.txId(), confirmRestore: true },
        loadConfig(world.config),
        deps,
      ));
  } finally {
    childProcess.execFileSync = original;
    syncBuiltinESMExports();
  }
}

test("issue #610 CP0: refuses valid metadata-identical swapped pre-deploy archive before stopping", (t) => {
  const { world, txId, txDir, archivePath } = setupDestructiveDoneWorld(t);
  writeFileSync(archivePath, buildSwappedArchiveBytes(archivePath));
  const beforeCalls = world.calls();
  const r = world.cliRun("rollback", "--transaction", txId, "--confirm-restore");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /does not match its recorded sha256/);
  assert.equal(world.journal().phase, PHASE.DONE);
  const counts = destructiveCounts(world, beforeCalls);
  assert.deepEqual([counts.stop, counts.forensic, counts.wipe], [0, 0, 0]);
  assert.ok(existsSync(join(world.volumeDir, "written-by-target.txt")));
  assert.deepEqual(listRestoreStageDirs(txDir), []);
});

test("issue #610 CP1: refuses symlink pointing to a valid sha-matching archive via O_NOFOLLOW", (t) => {
  const { world, txId, txDir, archivePath } = setupDestructiveDoneWorld(t);
  const validCopy = join(world.root, "valid-identical.tar.gz");
  copyFileSync(archivePath, validCopy);
  unlinkSync(archivePath);
  symlinkSync(validCopy, archivePath);
  const beforeCalls = world.calls();
  const r = world.cliRun("rollback", "--transaction", txId, "--confirm-restore");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /ELOOP|symbolic link/i);
  assert.equal(world.journal().phase, PHASE.DONE);
  const counts = destructiveCounts(world, beforeCalls);
  assert.deepEqual([counts.stop, counts.forensic, counts.wipe], [0, 0, 0]);
  assert.deepEqual(listRestoreStageDirs(txDir), []);
});

test("issue #610 CP-FIFO: refuses FIFO without blocking via O_NONBLOCK and fstat.isFile", (t) => {
  const { world, txId, txDir, archivePath } = setupDestructiveDoneWorld(t);
  unlinkSync(archivePath);
  execFileSync("mkfifo", [archivePath]);
  const beforeCalls = world.calls();
  const env = {
    ...process.env,
    KAOIRO_DEPLOY_DOCKER_BIN: join(world.root, "bin", "docker"),
    KAOIRO_DEPLOY_CURL_BIN: join(world.root, "bin", "curl"),
    FAKE_DOCKER_STATE: join(world.root, "docker-state.json"),
  };
  const r = spawnSync(
    process.execPath,
    [world.cli, "rollback", "--repo", world.work, "--config", world.config, "--transaction", txId, "--confirm-restore"],
    { env, encoding: "utf8", timeout: 1000 },
  );
  assert.equal(r.error, undefined, r.error?.message);
  assert.equal(r.signal, null);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /not a regular file/);
  assert.equal(world.journal().phase, PHASE.DONE);
  const counts = destructiveCounts(world, beforeCalls);
  assert.deepEqual([counts.stop, counts.forensic, counts.wipe], [0, 0, 0]);
  assert.deepEqual(listRestoreStageDirs(txDir), []);
});

for (const cp of [
  {
    id: "CP2",
    match: ({ file, args, txDir, world }) =>
      file === "tar" && args[0] === "tzf" && args[1]?.startsWith(join(txDir, ".restore-stage-")) &&
      world.journal().phase === PHASE.DONE,
  },
  {
    id: "CP3",
    match: ({ file, args, txDir }) =>
      file === "tar" && args[0] === "tvzf" && args[1]?.startsWith(join(txDir, ".restore-stage-")) &&
      args.includes("--numeric-owner"),
  },
  {
    id: "CP4-STOP",
    match: ({ file, args, dockerBin }) =>
      file === dockerBin && args[0] === "stop" && args[1] === "-t" && args[2] === "30",
  },
  {
    id: "CP4-FORENSIC",
    match: ({ file, args, dockerBin }) =>
      file === dockerBin && args[0] === "run" && args.includes("czf") && args.includes("/backup/rollback-forensic.tar.gz"),
  },
  {
    id: "CP5-ORIG",
    match: ({ file, args, txDir }) =>
      file === "tar" && args[0] === "tzf" && args[1] === join(txDir, "rollback-forensic.tar.gz"),
  },
  {
    id: "CP6",
    match: ({ file, args, dockerBin, world }) =>
      file === dockerBin && args[0] === "compose" &&
      !args.some((a) => a.endsWith("/recovery-compose.yaml")) &&
      !args.includes("-a") && args.slice(-3).join(" ") === "ps -q kaoiro" &&
      world.journal().phase === PHASE.ROLLBACK_RESTORING,
  },
]) {
  test(`issue #610 ${cp.id}: completes rollback from staged copy when original archive is swapped at ${cp.id}`, (t) => {
    const { world, preDeploy, txDir, archivePath } = setupDestructiveDoneWorld(t);
    const swappedBytes = buildSwappedArchiveBytes(archivePath);
    const dockerBin = join(world.root, "bin", "docker");
    let hooks = 0;
    const result = runRollbackWithExecHook(world, (file, args) => {
      if (!cp.match({ file, args, txDir, dockerBin, world })) return;
      hooks += 1;
      writeFileSync(archivePath, swappedBytes);
    });
    assert.equal(hooks, 1);
    assert.equal(result.phase, PHASE.ROLLED_BACK);
    assert.equal(world.journal().phase, PHASE.ROLLED_BACK);
    assertDestructive(world, preDeploy);
    assert.equal(readFileSync(join(world.volumeDir, "users.dets"), "utf8"), "ledger\n");
    assert.ok(!existsSync(join(world.volumeDir, "written-by-target.txt")));
    assert.deepEqual(listRestoreStageDirs(txDir), []);
  });
}

test("issue #610 CP5-STAGE-SHA: refuses valid swap of staged archive itself before wipe", (t) => {
  const { world, txDir, archivePath } = setupDestructiveDoneWorld(t);
  const swappedBytes = buildSwappedArchiveBytes(archivePath);
  const beforeCalls = world.calls();
  let tzf2Hooks = 0;
  assert.throws(
    () => runRollbackWithExecHook(world, (file, args) => {
      if (file !== "tar" || args[0] !== "tzf" || args[1] !== join(txDir, "rollback-forensic.tar.gz")) return;
      tzf2Hooks += 1;
      const stages = listRestoreStageDirs(txDir);
      assert.equal(stages.length, 1);
      const stagedPath = join(txDir, stages[0], "archive.tar.gz");
      chmodSync(stagedPath, 0o600);
      writeFileSync(stagedPath, swappedBytes);
      chmodSync(stagedPath, 0o400);
    }),
    (err) => err instanceof DeployError && /does not match its recorded sha256/.test(err.message),
  );
  assert.equal(tzf2Hooks, 1);
  assert.equal(world.journal().phase, PHASE.ROLLBACK_FORENSIC_ARCHIVED);
  const counts = destructiveCounts(world, beforeCalls);
  assert.deepEqual([counts.stop, counts.forensic, counts.wipe], [1, 1, 0]);
  assert.deepEqual(listRestoreStageDirs(txDir), []);
});

test("issue #610 CP-DOCKER-READ: enforces container sha256sum readability and digest match before stopping", (t) => {
  {
    const { world, preDeploy, txId, txDir } = setupDestructiveDoneWorld(t);
    const beforeCalls = world.calls();
    const r = world.cliRun("rollback", "--transaction", txId, "--confirm-restore");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(world.journal().phase, PHASE.ROLLED_BACK);
    assertDestructive(world, preDeploy);
    const calls = world.state().calls.slice(beforeCalls);
    const shaIdx = calls.findIndex((c) => /^run .*sha256sum \/backup\/archive\.tar\.gz$/.test(c));
    const stopIdx = calls.findIndex((c) => c.startsWith("stop -t 30 "));
    assert.notEqual(shaIdx, -1);
    assert.ok(shaIdx < stopIdx, "container sha256sum must precede stop");
    assert.deepEqual(listRestoreStageDirs(txDir), []);
  }
  for (const kind of ["fail", "corrupt"]) {
    const { world, txId, txDir } = setupDestructiveDoneWorld(t);
    const beforeCalls = world.calls();
    world.faults([{ match: "^run .*sha256sum", kind }]);
    const r = world.cliRun("rollback", "--transaction", txId, "--confirm-restore");
    assert.notEqual(r.status, 0);
    assert.equal(world.journal().phase, PHASE.DONE);
    const counts = destructiveCounts(world, beforeCalls);
    assert.equal(counts.sha256sum, 1);
    assert.deepEqual([counts.stop, counts.forensic, counts.wipe], [0, 0, 0]);
    assert.deepEqual(listRestoreStageDirs(txDir), []);
  }
});

test("issue #610 CP-SWEEP-AND-BOUNDARY: sweeps stale stages only in eligible destructive preflight and fails closed on sweep error", (t) => {
  {
    const { world, preDeploy, txId, txDir } = setupDestructiveDoneWorld(t);
    const staleDir = join(txDir, ".restore-stage-old");
    mkdirSync(staleDir, { mode: 0o700 });
    writeFileSync(join(staleDir, "archive.tar.gz"), "stale");
    const r = world.cliRun("rollback", "--transaction", txId, "--confirm-restore");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(staleDir), false);
    assert.equal(world.journal().phase, PHASE.ROLLED_BACK);
    assertDestructive(world, preDeploy);
  }
  {
    const { world, txId, txDir } = setupDestructiveDoneWorld(t);
    world.faults([{ match: "tar czf /backup/rollback-forensic.tar.gz", kind: "fail" }]);
    const first = world.cliRun("rollback", "--transaction", txId, "--confirm-restore");
    assert.notEqual(first.status, 0);
    assert.equal(world.journal().phase, PHASE.ROLLBACK_STOPPED);
    const staleDir = join(txDir, ".restore-stage-old");
    mkdirSync(staleDir, { mode: 0o700 });
    writeFileSync(join(staleDir, "archive.tar.gz"), "stale");
    const st = world.cliRun("status");
    assert.equal(st.status, 0, st.stderr);
    assert.equal(existsSync(staleDir), true, "status must never sweep stale stages");
    const beforeSecond = world.calls();
    const second = world.cliRun("rollback", "--transaction", txId, "--confirm-restore");
    assert.notEqual(second.status, 0);
    assert.equal(existsSync(staleDir), true, "rollback_stopped refusal must not sweep stale stages");
    const counts = destructiveCounts(world, beforeSecond);
    assert.deepEqual([counts.stop, counts.forensic, counts.wipe], [0, 0, 0]);
  }
  {
    const { world, txId, txDir } = setupDestructiveDoneWorld(t);
    // Assumes non-root UID so mode 0o500 with an entry triggers EACCES on rmSync.
    const unremovable = join(txDir, ".restore-stage-unremovable");
    mkdirSync(unremovable, { mode: 0o755 });
    writeFileSync(join(unremovable, "locked"), "keep");
    chmodSync(unremovable, 0o500);
    const beforeCalls = world.calls();
    try {
      const r = world.cliRun("rollback", "--transaction", txId, "--confirm-restore");
      assert.notEqual(r.status, 0);
      assert.ok(r.stderr.includes(unremovable), r.stderr);
      assert.equal(world.journal().phase, PHASE.DONE);
      const counts = destructiveCounts(world, beforeCalls);
      assert.deepEqual([counts.stop, counts.forensic, counts.wipe], [0, 0, 0]);
    } finally {
      chmodSync(unremovable, 0o700);
      rmSync(unremovable, { recursive: true, force: true });
    }
  }
});

test("issue #610 CP-LOW-SPACE: refuses insufficient staging space before creating staging directory or stopping", (t) => {
  const { world, txId, txDir } = setupDestructiveDoneWorld(t);
  const beforeCalls = world.calls();
  withWorldEnv(world, () => {
    assert.throws(
      () => runRollback(
        { repo: world.work, config: world.config, transaction: txId, confirmRestore: true },
        loadConfig(world.config),
        { readAvailableBytes: () => 0 },
      ),
      (err) => err instanceof DeployError && /insufficient free space/.test(err.message),
    );
  });
  assert.equal(world.journal().phase, PHASE.DONE);
  const counts = destructiveCounts(world, beforeCalls);
  assert.deepEqual([counts.stop, counts.forensic, counts.wipe], [0, 0, 0]);
  assert.deepEqual(listRestoreStageDirs(txDir), []);
});

test("issue #610 CP-CLEANUP-FAULTS: absorbs real EPIPE on destroyed stderr and rmSync EIO without masking ENOSPC", async (t) => {
  const { world, txId, txDir } = setupDestructiveDoneWorld(t);
  const beforeCalls = world.calls();
  const deployUrl = pathToFileURL(join(repoRoot, "server/deploy/kaoiro-server-deploy.mjs")).href;
  const configUrl = pathToFileURL(join(repoRoot, "server/deploy/kaoiro-deploy-config.mjs")).href;
  const driver = `
    import { readFileSync } from "node:fs";
    const { DeployError, runRollback } = await import(process.argv[1]);
    const { loadConfig } = await import(process.argv[2]);
    process.stdout.write("READY\\n");
    readFileSync(0);
    let outcome;
    try {
      runRollback(
        { repo: process.argv[3], config: process.argv[4], transaction: process.argv[5], confirmRestore: true },
        loadConfig(process.argv[4]),
        {
          writeStageChunk() { throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }); },
          removeStageDir() { throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" }); },
        },
      );
      outcome = { threw: false };
    } catch (err) {
      outcome = {
        threw: true,
        isDeployError: err instanceof DeployError,
        code: err?.code ?? null,
        message: err?.message ?? "",
      };
    }
    process.stdout.write(JSON.stringify(outcome) + "\\n");
  `;
  const env = {
    ...process.env,
    KAOIRO_DEPLOY_DOCKER_BIN: join(world.root, "bin", "docker"),
    KAOIRO_DEPLOY_CURL_BIN: join(world.root, "bin", "curl"),
    FAKE_DOCKER_STATE: join(world.root, "docker-state.json"),
  };
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", driver, deployUrl, configUrl, world.work, world.config, txId],
    { env, stdio: ["pipe", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderrBeforeReady = "";
  let resolved = false;
  await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.stderr.on("data", (chunk) => {
      if (!resolved) stderrBeforeReady += chunk.toString("utf8");
    });
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      if (!resolved && stdout.includes("READY\n")) {
        resolved = true;
        resolve();
      }
    });
    child.once("close", (code) => {
      if (!resolved) reject(new Error(`child closed before READY (code=${code}, stdout=${stdout}, stderr=${stderrBeforeReady})`));
    });
  });
  const stderrClosed = once(child.stderr, "close");
  child.stderr.destroy();
  await stderrClosed;
  child.stdin.end("GO\n");
  const [exitCode, signal] = await once(child, "close");
  assert.equal(signal, null);
  assert.equal(exitCode, 0, `expected exit 0 after EPIPE/EIO absorption, got ${exitCode}; stdout=${stdout}`);
  const lines = stdout.trim().split("\n");
  const outcome = JSON.parse(lines.at(-1));
  assert.equal(outcome.threw, true);
  assert.equal(outcome.isDeployError, true);
  assert.equal(outcome.code, "ENOSPC");
  assert.equal(world.journal().phase, PHASE.DONE);
  const counts = destructiveCounts(world, beforeCalls);
  assert.deepEqual([counts.stop, counts.forensic, counts.wipe], [0, 0, 0]);
  for (const d of listRestoreStageDirs(txDir)) rmSync(join(txDir, d), { recursive: true, force: true });
});
