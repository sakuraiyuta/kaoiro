import { createHash } from "node:crypto";

export function existingStoreObservation() {
  const path = "/var/lib/kaoiro/users.dets";
  const raw = JSON.stringify([{
    store: "users",
    env: "USERS",
    default_file: "users.dets",
    default_path: "/tmp/users.dets",
  }]);
  return {
    guard_schema: 2,
    old_image_id: `sha256:${"a".repeat(64)}`,
    target_image_id: `sha256:${"b".repeat(64)}`,
    path_policy: "textual_state_volume_v1",
    target_manifest_raw: raw,
    target_manifest_sha256: createHash("sha256").update(raw).digest("hex"),
    entries: {
      USERS: {
        kind: "existing",
        store_id: "users",
        target_env: "USERS",
        target_path: path,
        old_env: "USERS",
        old_effective_path: path,
        old_path_source: "env",
        volume_name: "state",
      },
    },
  };
}

const path = "/tmp/users.dets";
const unprobedStore = {
  declared: null,
  compose: path,
  container_effective: path,
  container_source: "default",
  assumed_default_source: "target_image",
  match: true,
};

export const v1Observations = {
  skipped: { skipped: true, reason: "persistence module absent" },
  unprobed: { skipped: false, entries: { USERS: unprobedStore } },
  unapproved: {
    skipped: false,
    entries: {
      USERS: {
        ...unprobedStore,
        compose: "/var/lib/kaoiro/users.dets",
        file_probe_path: path,
        file_probe_result: "absent",
        first_application: "never_existed",
      },
    },
  },
};
