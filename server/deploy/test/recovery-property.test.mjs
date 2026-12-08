import "../../../scripts/test/fixtures/test-isolation.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { execChildSync } from "../../../runner/deploy/child-process-environment.mjs";
import { PHASE } from "../kaoiro-deploy-phase.mjs";
import {
  OLD_IMAGE,
  PHASES,
  digestDir,
  makeWorld,
  parseNext,
  recoverFromKill,
  followHints,
  assertAgrees,
  assertNextUpdateAdmitted,
  assertNonDestructive,
  assertDestructive,
  UPDATE_APPROVED,
} from "../test-support/recovery-property-world.mjs";

// Property test for the recovery table (issue #695, landing unit L1;
// docs/plans/issue-695-transaction-state-table.md section 7.1). Each recipe
// drives the real CLI, in a subprocess, into one phase plus one durable side
// effect, asserts that residual, then executes the commands the CLI itself
// printed until a terminal phase, and checks the oracle for the operation
// that closed it. The Docker side is a stateful model
// (test-support/stateful-docker.mjs): these are control-flow assertions about the
// CLI, not measurements of Docker. Docker semantics the model relies on:
// `docker start` on a running container exits 0 (kaoiro-server-deploy.mjs,
// non-destructive rollback comment), `compose up` recreates a container whose
// image changed, `compose ps -q` lists running containers only.

test("stateful curl reads its sidecar under authority and ignores a conflicting legacy environment", (t) => {
  const world = makeWorld(t), curl = join(world.root, "bin", "curl");
  const readHealth = () => JSON.parse(execChildSync("authority", curl, [], { encoding: "utf8" }));
  assert.equal(readHealth().build_revision, world.oldSha);
  const conflicting = join(world.root, "wrong-state.json");
  writeFileSync(conflicting, JSON.stringify({
    containers: [{ service: "kaoiro", status: "running", image: "wrong" }],
    images: { wrong: { revision: "wrong-revision" } },
  }));
  const env = { ...process.env, FAKE_DOCKER_STATE: conflicting };
  assert.equal(JSON.parse(execFileSync(curl, [], { encoding: "utf8", env })).build_revision, world.oldSha);
  world.edit(state => { state.healthFailRevision = world.oldSha; });
  assert.equal(readHealth().build_revision, "starting");
  world.edit(state => { state.containers = []; });
  assert.throws(readHealth, error => error.status === 7 && /Failed to connect/.test(error.stderr));
  rmSync(curl + ".state");
  assert.throws(() => execFileSync(curl, [], { env, stdio: "pipe" }), error => error.status !== 0);
});

test("recovery property: compose and container inspection agree on the volume and bind mounts", (t) => {
  const world = makeWorld(t, { overrideMount: true });
  const check = () => {
    const config = world.compose("config", "--format", "json");
    assert.equal(config.status, 0, config.stderr);
    const plan = JSON.parse(config.stdout);
    const inspect = world.exec(["node", join(world.root, "bin", "docker"), "inspect", world.serviceContainer().id, "--format", "{{json .Mounts}}"]);
    assert.equal(inspect.status, 0, inspect.stderr);
    const mounts = JSON.parse(inspect.stdout);
    for (const entry of plan.services.kaoiro.volumes) {
      const actual = mounts.find((mount) => mount.Destination === entry.target);
      assert.ok(actual, entry.target);
      assert.equal(actual.Type, entry.type);
      if (entry.type === "volume") assert.equal(actual.Name, plan.volumes[entry.source].name);
      else {
        assert.equal(actual.Source, entry.source);
        assert.equal(actual.RW, !entry.read_only);
        assert.equal(Object.hasOwn(actual, "Name"), false);
      }
    }
    assert.equal(mounts.length, plan.services.kaoiro.volumes.length);
  };
  check();
  const result = world.update(...UPDATE_APPROVED);
  assert.equal(result.status, 0, result.stderr);
  check();
});

for (const [name, mount] of [
  ["null mount", null],
  ["primitive mount", 7],
  ["missing type", { Name: "other" }],
  ["non-string type", { Type: 7, Name: "other" }],
  ["empty type", { Type: "", Name: "other" }],
  ["missing volume name", { Type: "volume" }],
  ["non-string volume name", { Type: "volume", Name: 7 }],
  ["empty volume name", { Type: "volume", Name: "" }],
]) {
  test(`recovery property: malformed ${name} refuses before mutation`, (t) => {
    const world = makeWorld(t);
    const update = world.update(...UPDATE_APPROVED);
    assert.equal(update.status, 0, update.stderr);
    world.edit((s) => { s.containers.find((c) => c.service === "kaoiro").mounts = [mount]; });
    const before = digestDir(world.volumeDir);
    const phase = world.journal().phase;
    const calls = world.calls();
    const rollback = world.cliRun("rollback", "--transaction", world.txId(), "--confirm-restore", "--fleet-stopped");
    assert.notEqual(rollback.status, 0);
    assert.match(rollback.stderr, /malformed Docker mount metadata/);
    const added = world.state().calls.slice(calls);
    assert.ok(!added.some((call) => call.startsWith("stop ") || call.includes("rollback-forensic.tar.gz") || call.includes("find /data -mindepth 1 -maxdepth 1 -exec rm")));
    assert.equal(world.journal().phase, phase);
    assert.equal(digestDir(world.volumeDir), before);
  });
}

test("recovery property: foreign running volume consumer with a nameless bind refuses before mutation", (t) => {
  const world = makeWorld(t);
  const update = world.update(...UPDATE_APPROVED);
  assert.equal(update.status, 0, update.stderr);
  const foreignId = "0".repeat(63) + "1";
  const ownId = world.serviceContainer().id;
  assert.ok(foreignId < ownId);
  world.edit((s) => s.containers.push({ id: foreignId, name: "foreign", image: s.containers[0].image,
    status: "running", service: "other", labels: { "com.docker.compose.project": "other" }, mounts: [
      { Type: "volume", Name: s.volume.name, Destination: "/data" },
      { Type: "bind", Source: "/srv/other", Destination: "/other", RW: false },
    ] }));
  const before = digestDir(world.volumeDir);
  const phase = world.journal().phase;
  const calls = world.calls();
  const rollback = world.cliRun("rollback", "--transaction", world.txId(), "--confirm-restore", "--fleet-stopped");
  assert.notEqual(rollback.status, 0);
  assert.match(rollback.stderr, /does not belong to/);
  const added = world.state().calls.slice(calls);
  assert.ok(added.some((call) => call.startsWith(`inspect ${foreignId} `)));
  assert.ok(!added.some((call) => call.startsWith(`inspect ${ownId} `)));
  assert.ok(!added.some((call) => call.startsWith("stop ") || call.includes("rollback-forensic.tar.gz") || call.includes("find /data -mindepth 1 -maxdepth 1 -exec rm")));
  assert.equal(world.journal().phase, phase);
  assert.equal(digestDir(world.volumeDir), before);
});

// Phase plus durable side effect. `residual` is asserted before any recovery
// runs, so a recipe that does not reach its declared state fails as a recipe.
const RECIPES = [
  { name: "preflight: rollback tag fails", phase: PHASE.PREFLIGHT, args: [],
    faults: [{ match: "^tag \\S+ kaoiro-server:rollback-", kind: "fail" }],
    residual: (w) => assert.equal(w.latest(), OLD_IMAGE), via: ["rollback"], oracle: "record-close" },
  { name: "preflight: killed after the rollback tag", phase: PHASE.PREFLIGHT, args: [],
    faults: [{ match: "^tag \\S+ kaoiro-server:rollback-", kind: "kill-after" }],
    residual: (w) => assert.equal(w.locks().length, 1), via: ["rollback"], oracle: "record-close" },
  // Fails after `compose build` moved `latest`, so only the restore puts it back.
  { name: "old_image_saved: failure after the build moved latest (latest restored)", phase: PHASE.OLD_IMAGE_SAVED, args: [],
    faults: [{ match: "^tag kaoiro-server:latest kaoiro-server:", kind: "fail" }],
    residual: (w, r) => { assert.equal(w.latest(), OLD_IMAGE); assert.match(r.stderr, /confirmed by read-back/); },
    via: ["rollback", "update"], oracle: "non-destructive", clearFaults: true },
  { name: "old_image_saved: killed after the build (latest moved)", phase: PHASE.OLD_IMAGE_SAVED, args: [],
    faults: [{ match: "^compose build", kind: "kill-after" }],
    residual: (w) => assert.notEqual(w.latest(), OLD_IMAGE), via: ["rollback", "update"], oracle: "non-destructive", clearFaults: true },
  { name: "old_image_saved: build failure with a pre-bridge fleet (issue 584)", phase: PHASE.OLD_IMAGE_SAVED, args: [],
    world: { fleet: null }, faults: [{ match: "^compose build", kind: "fail" }],
    residual: (w) => assert.equal(w.latest(), OLD_IMAGE), via: ["rollback"], oracle: "non-destructive" },
  { name: "build_prepared: probe fails, killed right after latest is restored", phase: PHASE.BUILD_PREPARED, args: [],
    faults: [{ match: "PersistencePaths\\.beam", kind: "fail" }, { match: "^tag sha256:\\S+ kaoiro-server:latest", kind: "kill-after" }],
    residual: (w) => { assert.equal(w.latest(), OLD_IMAGE); assert.equal(w.locks().length, 1); },
    via: ["rollback", "update"], oracle: "non-destructive", clearFaults: true },
  { name: "env_consistency_checked: stopped at the maintenance gate", phase: PHASE.ENV_CONSISTENCY_CHECKED, args: [],
    faults: [], residual: () => {}, via: ["rollback", "update"], oracle: "non-destructive" },
  { name: "maintenance_gate_passed: pre-bridge fleet refuses the stop", phase: PHASE.MAINTENANCE_GATE_PASSED, args: UPDATE_APPROVED,
    world: { fleet: null }, faults: [], residual: (w) => assert.equal(w.serviceContainer().status, "running"),
    via: ["rollback"], oracle: "non-destructive" },
  { name: "stopping: killed before compose stop", phase: PHASE.STOPPING, args: UPDATE_APPROVED,
    faults: [{ match: "^compose stop", kind: "kill-before" }],
    residual: (w) => assert.equal(w.serviceContainer().status, "running"), via: ["rollback"], oracle: "non-destructive" },
  { name: "stopping: killed after compose stop", phase: PHASE.STOPPING, args: UPDATE_APPROVED,
    faults: [{ match: "^compose stop", kind: "kill-after" }],
    residual: (w) => assert.equal(w.serviceContainer().status, "exited"), via: ["rollback"], oracle: "non-destructive" },
  { name: "stopped: unclean stop", phase: PHASE.STOPPED, args: UPDATE_APPROVED, stopExitCode: 137, faults: [],
    residual: (w, r) => { assert.equal(w.serviceContainer().status, "exited"); assert.doesNotMatch(r.stderr, /docker start/); },
    via: ["rollback"], oracle: "non-destructive" },
  { name: "mount_resolved: partial archive", phase: PHASE.MOUNT_RESOLVED, args: UPDATE_APPROVED,
    faults: [{ match: "tar czf /backup/archive.tar.gz", kind: "corrupt" }],
    residual: (w) => assert.equal(w.serviceContainer().status, "exited"), via: ["rollback"], oracle: "non-destructive" },
  { name: "archived: latest pin fails", phase: PHASE.ARCHIVED, args: UPDATE_APPROVED,
    faults: [{ match: "^tag sha256:\\S+ kaoiro-server:latest", kind: "fail" }],
    residual: (w) => assert.equal(w.serviceContainer().status, "exited"), via: ["rollback"], oracle: "non-destructive" },
  { name: "archived: killed after the latest pin", phase: PHASE.ARCHIVED, args: UPDATE_APPROVED,
    faults: [{ match: "^tag sha256:\\S+ kaoiro-server:latest", kind: "kill-after" }],
    residual: (w) => { assert.notEqual(w.latest(), OLD_IMAGE); assert.equal(w.serviceContainer().status, "exited"); },
    via: ["rollback"], oracle: "non-destructive" },
  { name: "starting: compose up fails", phase: PHASE.STARTING, args: UPDATE_APPROVED,
    faults: [{ match: "^compose up -d --no-build$", kind: "fail" }],
    residual: (w) => assert.equal(w.serviceContainer().status, "exited"), via: ["rollback"], oracle: "destructive" },
  { name: "starting: killed after compose up (new container running)", phase: PHASE.STARTING, args: UPDATE_APPROVED,
    faults: [{ match: "^compose up -d --no-build$", kind: "kill-after" }],
    residual: (w) => assert.equal(w.serviceContainer().image === OLD_IMAGE, false), via: ["rollback"], oracle: "destructive" },
  { name: "up: the target never reports healthy", phase: PHASE.UP, args: UPDATE_APPROVED, healthFailsForTarget: true,
    faults: [], residual: (w) => assert.equal(w.serviceContainer().status, "running"), via: ["rollback"], oracle: "destructive" },
  { name: "healthy: restarted during the stability window", phase: PHASE.HEALTHY, args: UPDATE_APPROVED, restartBump: true,
    faults: [], residual: () => {}, via: ["rollback"], oracle: "destructive" },
];

function reach(t, recipe) {
  const world = makeWorld(t, recipe.world ?? {});
  world.edit((s) => {
    s.faults = recipe.faults;
    if (recipe.stopExitCode !== undefined) s.stopExitCode = recipe.stopExitCode;
    if (recipe.healthFailsForTarget) s.healthFailRevision = world.target;
    if (recipe.restartBump) s.restartBump = true;
  });
  const preDeploy = digestDir(world.volumeDir);
  const r = world.update(...recipe.args);
  assert.notEqual(r.status, 0, `${recipe.name}: the injected run should not succeed\n${r.stderr}`);
  assert.equal(world.journal().phase, recipe.phase, `${recipe.name}: reached ${world.journal().phase}\n${r.stderr}`);
  recipe.residual(world, r);
  return { world, r, preDeploy };
}

for (const recipe of RECIPES) {
  for (const prefer of recipe.via) {
    test(`recovery property: ${recipe.name}, closed by ${prefer}`, (t) => {
      const { world, r, preDeploy } = reach(t, recipe);
      let candidates;
      if (r.signal === "SIGKILL") {
        candidates = recoverFromKill(world, ["update", "--target", world.target, ...recipe.args]);
      } else {
        candidates = parseNext(r.stderr);
        assertAgrees(world, candidates);
      }
      if (recipe.clearFaults) world.faults([]);
      if (prefer === "update") world.edit((s) => { s.fleet = { schema: 1, hosts: [], wrappers: [] }; s.healthFailRevision = null; });
      // The old server keeps writing while the transaction is open; a
      // non-destructive rollback must keep that write.
      if (recipe.oracle === "non-destructive" && world.serviceContainer().status === "running") {
        writeFileSync(join(world.volumeDir, "written-by-old.txt"), "old\n");
      }
      const volumeBefore = digestDir(world.volumeDir);
      const callsBefore = world.calls();
      const result = followHints(world, candidates, prefer);
      if (prefer === "update") {
        assert.equal(result.phase, PHASE.DONE);
        assert.equal(world.state().images[world.serviceContainer().image].revision, world.target);
        return;
      }
      assert.equal(result.phase, PHASE.ROLLED_BACK);
      if (recipe.oracle === "record-close") assert.equal(world.calls(), callsBefore, "record-close must not call docker");
      if (recipe.oracle === "non-destructive") assertNonDestructive(world, volumeBefore);
      if (recipe.oracle === "destructive") assertDestructive(world, preDeploy);
      assertNextUpdateAdmitted(world, recipe.nextUpdate ?? null);
    });
  }
}

test("recovery property: every non-terminal update phase is reached by at least one recipe or is deferred", () => {
  const reached = new Set(RECIPES.map((r) => r.phase));
  const deferred = new Set([PHASE.ROLLBACK_STOPPED, PHASE.ROLLBACK_FORENSIC_ARCHIVED, PHASE.ROLLBACK_RESTORING,
    PHASE.ROLLBACK_RESTORED]);
  // done is reached by the explicit-rollback test.
  for (const phase of PHASES) {
    if (phase === PHASE.ROLLED_BACK || phase === PHASE.DONE) continue;
    assert.ok(reached.has(phase) || deferred.has(phase), `no recipe reaches ${phase}`);
  }
});
