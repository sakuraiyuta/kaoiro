import "../../../scripts/test/fixtures/test-isolation.mjs";
import assert from "node:assert/strict";
import {
  mkdirSync, readdirSync, readFileSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { PHASE } from "../kaoiro-deploy-phase.mjs";
import { v1Observations } from "../test-support/env-observation.mjs";
import { makeWorld } from "../test-support/recovery-property-world.mjs";

const phaseError =
  /observation for phase env_consistency_checked does not match its schema/;
const manifestError = /manifest\.json .* does not match the expected shape/;

test("deploy CLI refuses an unfinished v1 history without skipping it", (t) => {
  const world = makeWorld(t);
  const prepared = world.update();
  assert.equal(prepared.status, 64, prepared.stderr);
  assert.match(prepared.stderr, /requires --maintenance-approved/);
  const journal = world.journal();
  const id = world.txId();
  const dir = join(world.backupRoot, id);
  const path = join(dir, "journal.json");
  assert.equal(journal.phase, PHASE.ENV_CONSISTENCY_CHECKED);
  journal.history.at(-1).observation = v1Observations.unapproved;
  writeFileSync(path, JSON.stringify(journal));
  const before = readFileSync(path);

  const calls = world.calls();
  for (const flags of [[], ["--transaction", id]]) {
    const update = world.update("--maintenance-approved", ...flags);
    assert.equal(update.status, 1, update.stderr);
    assert.match(update.stderr, phaseError);
  }
  const rollback = world.cliRun("rollback", "--transaction", id);
  assert.equal(rollback.status, 1, rollback.stderr);
  assert.match(rollback.stderr, phaseError);
  assert.equal(world.calls(), calls, "refusals happen before Docker calls");
  assert.deepEqual(readFileSync(path), before);
  assert.deepEqual(readdirSync(world.backupRoot), [id]);
  assert.deepEqual(world.locks(), []);

  const preview = world.cliRun("rollback", "--transaction", id, "--dry-run");
  assert.equal(preview.status, 1, preview.stderr);
  assert.match(preview.stderr, phaseError);
  const status = world.cliRun("status");
  assert.equal(status.status, 0, status.stderr);
  const report = JSON.parse(status.stdout);
  assert.equal(report.container.running, true);
  assert.equal(report.health.build_revision, world.oldSha);
  assert.deepEqual(report.locks, []);
  assert.deepEqual(report.doneTransactions, []);
  assert.match(report.unfinishedTransaction.error, phaseError);
  assert.equal(report.unfinishedTransaction.directory, dir);
});

test("a rolled-back v1 history stays out of discovery and rollback", (t) => {
  const world = makeWorld(t);
  const updated = world.update("--maintenance-approved");
  assert.equal(updated.status, 0, updated.stderr);
  const currentId = world.txId();
  const journal = world.journal();
  const guard = journal.history.findIndex(
    (entry) => entry.phase === PHASE.ENV_CONSISTENCY_CHECKED,
  );
  assert.ok(guard >= 0);
  journal.history = journal.history.slice(0, guard + 1);
  journal.history.at(-1).observation = v1Observations.unprobed;
  journal.history.push({
    phase: PHASE.ROLLED_BACK,
    at: journal.history.at(-1).at,
    observation: { fleet_guard: "skipped" },
  });
  const id = "20000101T000000Z";
  journal.transaction_id = id;
  journal.phase = PHASE.ROLLED_BACK;
  const dir = join(world.backupRoot, id);
  mkdirSync(dir);
  writeFileSync(join(dir, "journal.json"), JSON.stringify(journal));

  const status = world.cliRun("status");
  assert.equal(status.status, 0, status.stderr);
  const report = JSON.parse(status.stdout);
  assert.equal(report.unfinishedTransaction, null);
  assert.deepEqual(report.doneTransactions.map(({ id }) => id), [currentId]);
  assert.equal(report.doneTransactions[0].envConsistency.guard_schema, 2);

  const calls = world.calls();
  const rollback = world.cliRun("rollback", "--transaction", id);
  assert.equal(rollback.status, 1, rollback.stderr);
  assert.match(rollback.stderr, phaseError);
  assert.equal(world.calls(), calls);
});

test("confirmed rollback refuses a completed transaction's v1 manifest", (t) => {
  const world = makeWorld(t);
  const updated = world.update("--maintenance-approved");
  assert.equal(updated.status, 0, updated.stderr);
  const id = world.txId();
  const dir = join(world.backupRoot, id);
  const journalPath = join(dir, "journal.json");
  const manifestPath = join(dir, "manifest.json");
  const journal = readFileSync(journalPath);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.env_consistency.guard_schema, 2);
  manifest.env_consistency = v1Observations.skipped;
  writeFileSync(manifestPath, JSON.stringify(manifest));

  const preview = world.cliRun("rollback", "--transaction", id, "--dry-run");
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).destructive, true);

  const calls = world.calls();
  const rollback = world.cliRun("rollback", "--transaction", id,
    "--confirm-restore");
  assert.equal(rollback.status, 1, rollback.stderr);
  assert.match(rollback.stderr, manifestError);
  assert.equal(world.calls(), calls, "manifest refusal precedes Docker calls");
  assert.deepEqual(readFileSync(journalPath), journal);
  assert.deepEqual(world.locks(), []);

  const status = world.cliRun("status");
  assert.equal(status.status, 0, status.stderr);
  const [done] = JSON.parse(status.stdout).doneTransactions;
  assert.deepEqual(done, {
    id,
    sourceSha: null,
    targetSha: null,
    envConsistency: null,
    doneAt: JSON.parse(journal).history.at(-1).at,
  });
});
