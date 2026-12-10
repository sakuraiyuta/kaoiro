import "../../../scripts/test/fixtures/test-isolation.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { existingStoreObservation, v1Observations }
  from "../test-support/env-observation.mjs";

import {
  isValidManifestShape,
  isComposePlan,
  ManifestError,
  readManifest,
  writeManifest,
} from "../kaoiro-deploy-manifest.mjs";

function validManifest() {
  return {
    schema_version: 1,
    transaction_id: "20260906T101500Z",
    compose_artifact: { path: "server/docker-compose.yaml", sha256: "a".repeat(64) },
    env_consistency: existingStoreObservation(),
    image_id: "sha256:" + "b".repeat(64),
    source_sha: "c".repeat(40),
    target_sha: "d".repeat(40),
    volume_id: "kaoiro_kaoiro-state",
    archive: { path: "/backup/kaoiro-dets-1.tar.gz", sha256: "e".repeat(64) },
    required_entries: [
      { path: "users.dets", owner: "1000:1000", mode: "0600" },
    ],
    rollback_tag: `kaoiro-server:rollback-${"c".repeat(40)}`,
  };
}

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kaoiro-deploy-manifest-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("isValidManifestShape accepts a well-formed manifest", () => {
  assert.equal(isValidManifestShape(validManifest()), true);
});

for (const [name, observation] of Object.entries(v1Observations)) {
  test(`isValidManifestShape rejects a ${name} v1 env observation`, () => {
    assert.equal(isValidManifestShape({
      ...validManifest(),
      env_consistency: observation,
    }), false);
  });
}

test("isValidManifestShape rejects a corrupt v2 env observation", () => {
  const manifest = validManifest();
  manifest.env_consistency.target_manifest_sha256 = "0".repeat(64);
  assert.equal(isValidManifestShape(manifest), false);
});

test("isValidManifestShape rejects a bad source_sha", () => {
  const bad = validManifest();
  bad.source_sha = "not-a-sha";
  assert.equal(isValidManifestShape(bad), false);
});

test("isValidManifestShape rejects a missing compose_artifact sha256", () => {
  const bad = validManifest();
  delete bad.compose_artifact.sha256;
  assert.equal(isValidManifestShape(bad), false);
});

test("isValidManifestShape rejects a required_entries item without owner", () => {
  const bad = validManifest();
  bad.required_entries = [{ path: "users.dets", mode: "0600" }];
  assert.equal(isValidManifestShape(bad), false);
});

test("isValidManifestShape rejects an unknown schema_version", () => {
  const bad = validManifest();
  bad.schema_version = 2;
  assert.equal(isValidManifestShape(bad), false);
});

test("isValidManifestShape rejects an image_id that is not a sha256 digest", () => {
  const bad = validManifest();
  bad.image_id = "not-an-image";
  assert.equal(isValidManifestShape(bad), false);
});

test("isValidManifestShape rejects a required_entries owner that is not numeric uid:gid", () => {
  const bad = validManifest();
  bad.required_entries = [{ path: "users.dets", owner: "banana", mode: "0600" }];
  assert.equal(isValidManifestShape(bad), false);
});

test("isValidManifestShape rejects a required_entries mode that is not octal", () => {
  const bad = validManifest();
  bad.required_entries = [{ path: "users.dets", owner: "1000:1000", mode: "banana" }];
  assert.equal(isValidManifestShape(bad), false);
});

test("isValidManifestShape rejects duplicate required_entries paths", () => {
  const bad = validManifest();
  bad.required_entries = [
    { path: "users.dets", owner: "1000:1000", mode: "0600" },
    { path: "users.dets", owner: "1000:1000", mode: "0644" },
  ];
  assert.equal(isValidManifestShape(bad), false);
});

test("isValidManifestShape rejects a bare per-key map with no skipped discriminator (the pre-#220 shape)", () => {
  const bad = validManifest();
  bad.env_consistency = {
    KAOIRO_CLIENT_TOKENS: {
      declared: "set",
      compose: "set",
      container_effective: "set",
      container_source: "env",
      match: true,
    },
  };
  assert.equal(isValidManifestShape(bad), false);
});

// director ruling 2026-09-06: recorded so retention's docker-tag cleanup
// reads the tag from the manifest, never a docker-image-list glob.
test("isValidManifestShape rejects a malformed rollback_tag", () => {
  const bad = validManifest();
  bad.rollback_tag = "kaoiro-server:rollback-not-a-sha";
  assert.equal(isValidManifestShape(bad), false);
});

test("isValidManifestShape rejects a rollback_tag naming a different sha than source_sha", () => {
  const bad = validManifest();
  bad.rollback_tag = `kaoiro-server:rollback-${"9".repeat(40)}`;
  assert.equal(isValidManifestShape(bad), false);
});

test("writeManifest then readManifest round-trips", () => {
  const manifest = validManifest();
  writeManifest(dir, manifest);
  assert.deepEqual(readManifest(dir), manifest);
});

test("writeManifest refuses a malformed manifest", () => {
  const bad = validManifest();
  bad.volume_id = "";
  assert.throws(() => writeManifest(dir, bad), ManifestError);
});

test("readManifest throws when manifest.json is absent", () => {
  assert.throws(() => readManifest(dir), ManifestError);
});

test("readManifest throws on invalid JSON", () => {
  writeManifest(dir, validManifest());
  const target = join(dir, "manifest.json");
  // Overwrite directly — writeManifest itself only ever writes valid JSON.
  writeFileSync(target, "not json at all");
  assert.throws(() => readManifest(dir), ManifestError);
});

function composePlanFixture() {
  return { compose_sha256: "a".repeat(64), env_sha256: "b".repeat(64),
    identity: { project_name: "fixture", services: ["kaoiro"], service_mounts: [] },
    compose_files: [{ source: "docker-compose.yaml", path: "/fixture/base", sha256: "c".repeat(64) },
      { source: "docker-compose.override.yml", path: "/fixture/copy", sha256: "d".repeat(64) }] };
}

for (const field of ["recovery_plan", "target_plan"]) {
  test(`Compose inputs: manifest validates new ${field} but reads legacy plans`, () => {
    const value = validManifest();
    value[field] = { compose_sha256: "a".repeat(64) };
    assert.equal(isValidManifestShape(value), true);
    value[field] = composePlanFixture();
    assert.equal(isValidManifestShape(value), true);
    for (const mutate of [p => { p.compose_files = []; }, p => { p.compose_files.reverse(); },
      p => { p.compose_files[1].path = p.compose_files[0].path; }, p => { p.compose_files[0].sha256 = "bad"; },
      p => { delete p.identity; }, p => { p.compose_files.push(p.compose_files[1]); }]) {
      value[field] = composePlanFixture(); mutate(value[field]);
      assert.equal(isValidManifestShape(value), false);
    }
  });
}


test("Compose inputs: strict plan field domains reject malformed values", () => {
  for (const value of [null, undefined, false, 1, "plan", [], Object.assign(() => {}, composePlanFixture())]) assert.equal(isComposePlan(value), false);
  const invalid = [
    p => { p.compose_sha256 = [p.compose_sha256]; }, p => { p.env_sha256 = [p.env_sha256]; },
    p => { p.compose_sha256 = "bad"; }, p => { p.env_sha256 = "bad"; },
    p => { p.identity = null; }, p => { p.identity = false; },
    p => { p.identity = Object.assign(() => {}, p.identity); },
    p => { p.identity.project_name = 1; }, p => { p.identity.project_name = ""; },
    p => { p.identity.services = null; }, p => { p.identity.services = [1]; }, p => { p.identity.services = [""]; },
    p => { p.identity.service_mounts = null; }, p => { p.identity.service_mounts = [null]; },
    p => { p.identity.service_mounts = [Object.assign(() => {}, { type: "volume", source: "data" })]; },
    p => { p.identity.service_mounts = [{ type: 1, source: "volume" }]; },
    p => { p.identity.service_mounts = [{ type: "volume", source: 1 }]; },
    p => { p.compose_files = null; }, p => { p.compose_files = "files"; }, p => { p.compose_files = []; },
    p => { p.compose_files[0] = null; }, p => { p.compose_files[0] = Object.assign(() => {}, p.compose_files[0]); }, p => { p.compose_files[0].source = "other.yaml"; },
    p => { p.compose_files[1].source = "other.yml"; }, p => { p.compose_files[0].path = 1; },
    p => { p.compose_files[0].path = ""; }, p => { p.compose_files[0].sha256 = ["c".repeat(64)]; },
    p => { p.compose_files[0].sha256 = "bad"; },
    p => { p.compose_files.push({ source: "extra", path: "/fixture/extra", sha256: "e".repeat(64) }); },
    p => { p.compose_files[1].path = p.compose_files[0].path; },
  ];
  for (const [index, change] of invalid.entries()) {
    const plan = composePlanFixture(); change(plan);
    assert.equal(isComposePlan(plan), false, `invalid domain case ${index}`);
  }
  for (const suffix of ["yaml", "yml"]) {
    const plan = composePlanFixture(); plan.compose_files[1].source = `docker-compose.override.${suffix}`;
    plan.identity.service_mounts.push({ type: "volume", source: "data" });
    assert.equal(isComposePlan(plan), true);
  }
});
