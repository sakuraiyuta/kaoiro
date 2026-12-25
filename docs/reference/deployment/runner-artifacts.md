---
title: Runner artifacts
description: The release-profile install-root layout and the activation contract governing what may become `current`.
status: accepted
last_updated: 2026-12-16
related: [deployment]
---

# Runner artifacts

## Layout

```text
<install-root>/
  releases/<revision>[-dirty]/   # tarball expansion; immutable thereafter
  current  -> releases/<revision>   # unit ExecStart goes through this
  previous -> releases/<revision>   # rollback target
```

The default `<install-root>` is Linux `${XDG_DATA_HOME:-~/.local/share}/kaoiro`
and macOS `~/Library/Application Support/kaoiro`. Override with
`KAOIRO_RUNNER_INSTALL_DIR` or each script's `--install-dir`. macOS is supported
for the initial install only; automatic update and rollback are available only on
Linux with systemd ([Runner update and rollback](../../operations/runner-update-and-rollback.md)).

**Estimate disk space.** Budget for each retained release (three by
default) and for the managed engine pins in the separate shared
[engine store](../configuration/runner.md#engine-store). The
[bundled archive](../../release/v2026.11.20.1.md#bundled-runner-and-wrappers)
contains the JavaScript entry and platform libraries; Claude and Codex
executables are acquired separately and shared across releases.

`.lock.*` (exclusive locks) and `.staging.*` (expansion/build work areas) are
created directly under the install root. Staging from a run that missed its EXIT
trap (for example SIGKILL) is **garbage-collected immediately after the next run
acquires the lock**, so it does not accumulate.

**GC is prefix-scoped; each script targets only what it created**—install only
`.staging.install.*`, update only `.staging.build.*`. Deletion is justified only
when no other run of that script is active, within the scope guaranteed by its
lock. Install and update have separate locks, and update calls install; a glob
spanning both once let a **nested install delete an update's in-use build
directory** (`--from-repo` failed entirely; issue #219 review round 2). Lock
directories use the `.lock.*` prefix and match neither glob.

## Bundle targets

The [builder](../../operations/runner-install.md#creating-distribution-tarballs)
passes the selected target to the verifier. For Linux x64 and Linux arm64
the manifest must include a `sharp` addon and a libvips library for each
of glibc and musl. Darwin arm64 requires one pair. The builder records
the version and SHA-256 of the target Codex executable in
`dist/codex-native.json`. Acquisition checks them on a fresh install
into the engine store.

The archive root also carries `THIRD-PARTY-NOTICES.txt`. The builder writes it
with `scripts/collect-notices.mjs` before `MANIFEST.json`, so the manifest
hashes it like any other file. The build fails when the file is missing or
empty. See [THIRD-PARTY-LICENSES.md](../../../THIRD-PARTY-LICENSES.md#notices-shipped-with-the-release).

Install, switch and launch use their own adjacent verifier, which selects
the platform and architecture of the Node process. For a Linux arm64 image,
use the matching tools in a fresh root. An updater whose verifier lacks that
target cannot install the bundle. It uses its own installer, Codex guard and
switch even though acquisition runs the candidate's engines script.

## Activation contract (what may become `current`)

| Target | Contract |
|---|---|
| ID eligible for `current` | **Only a clean 40-digit hex**. `-dirty` / `unknown` require explicit `--allow-dirty` on a dev host |
| Reinstall a clean release | **Cannot replace** (content-addressed; reinstall is a no-op and has no override flag) |
| Reinstall dirty / unknown | Rejected by default; `--allow-dirty` permits replacement, but not while pointed to by `current` / `previous` |
| Rollback | No gate; `previous` was activated once already |

Replacement during an update is refused; this page is the current contract
where the table in ADR-0018 differs.

**Before a production update, confirm `git status --porcelain` is empty.** A build
from a dirty tree produces a `-dirty` ID and is rejected **before stopping the
runner** (the release-identity contract in [ADR-0018](../../adr/0018-runner-distribution.md)).
`--allow-dirty` is for development hosts; in production it makes `current` a name
whose contents are not fixed.

## Restart policy and exit codes

- On SIGTERM or SIGINT, the running runner sends SIGTERM to its direct
  wrappers and waits up to **20 seconds** for their exit. In-flight ACP
  probe cleanup runs in parallel. The runner then exits with **exit 0**,
  which systemd and launchd treat as an intentional stop.
- If any wrapper exit remains unconfirmed at the deadline, the runner
  logs `runner: wrapper shutdown deadline reached` with the unconfirmed
  count and up to eight agent IDs, engines and PIDs. A server outage can
  leave wrappers waiting for delivery retirement or a disconnect reply.
  The warning can list such wrappers while they finish normal cleanup,
  including during systemd's subsequent `final-sigterm` phase.
- On systemd, ordinary stops still finish once cleanup drains, typically
  in a few seconds. With the shipped unit, a direct wrapper that survives
  both stop phases can delay systemd's SIGKILL to approximately **50 s**
  (20 s runner wait plus 30 s final grace), compared with around 30 s
  after a prompt runner exit. A descendant that outlives a promptly
  exiting wrapper can still hit the 30 s final grace. These timings
  describe the service manager's phases and are estimates.
- The macOS LaunchAgent uses launchd's system-defined stop grace. If that
  grace expires first, launchd can kill the runner before it logs the
  warning or exits 0.
- The launch shim returns **exit 78** (`EX_CONFIG`) on configuration errors
  (missing config / node not found / release verification failure).
  Verification is performed by
  [`deploy/verify-release.mjs`](../../../runner/deploy/verify-release.mjs), and
  **the shim does not build** (issue #219).
- The key point is to **map any verification failure to 78**. In a scheme
  listing several sentinels, deleting even a single module from the actual
  dist passed verification and crashed on import with node's exit 1 —
  failing to match `RestartPreventExitStatus=78` and causing a **restart loop**.
  Using 78 leaves the service stopped in a failed state, with the reason
  visible in `systemctl --user status`.
- The builder writes `MANIFEST.json`. The
  [verifier](../../../runner/deploy/verify-release.mjs) checks the bundle
  entry (`dist/kaoiro.mjs`), required platform libraries, metadata and deploy
  tools. Startup checks existence; install and switch also check digests.
  **The discriminator for fallback is the presence of `VERSION`, not whether
  the manifest could be read.** Only the builder writes `VERSION`, and it writes
  `MANIFEST.json` in the same run. Therefore, a tree with `VERSION` and without a
  manifest indicates that "the release lost files", not a repo-direct checkout
  — this case is rejected with exit 78. Fallback occurs only when `VERSION` is
  also absent. Read errors other than `ENOENT` are treated as "unreadable" rather
  than "absent".
- For the **legacy, unbundled layout**, install and switch
  independently re-derive the module graph (actually following the imports
  written in each module) and reject modules that the manifest missed. Directory
  enumeration cannot detect deletion — because deleted files also disappear from
  the enumeration. Even if `args.js` is deleted, `dist/cli.js` still imports
  `./args.js`, so that dangling reference becomes the clue for detection.
  **Trust boundary: the input to re-derivation is `package.json` within the same
  tree.** An entity capable of rewriting `MANIFEST.json` can also rewrite
  dependency declarations, so **this is not tamper resistance.** It closes only
  the builder's own bugs and partial, unsophisticated corruption after
  distribution. If guarantees beyond that threshold are needed, separate
  signatures or digests outside the tree should be considered. systemd stops in
  a failed state without restarting via `RestartPreventExitStatus=78` — the
  cause appears in `systemctl --user status`. Because launchd has no equivalent
  setting, it merely spaces restarts with `ThrottleInterval=30`; look at the log
  file for the cause.
- While disconnected from the server, the runner itself continues
  reconnecting (the process does not exit), so the only restart target for the
  service manager is process death.

## See Also

- [Runner update and rollback](../../operations/runner-update-and-rollback.md).
- [Multi-host deployment architecture](../../architecture/deployment.md).

## Codex native check

The manifest builder includes every regular file under `deploy/`. Candidate
verification additionally uses `--require-deploy-manifest` with
`--require-manifest --hash`; it independently requires the existing deploy
entry points, `kaoiro-runner-codex-state.mjs` and `codex-native.mjs`.
`codex-snapshot.mjs` and `codex-service.mjs` are empty and stay only because
older updaters require their names. Native payload comparison uses both actual
backend resolvers, requires their canonical paths to agree, rejects ambiguous
payloads, and hashes that executable. Native payloads remain outside the
general runtime manifest. See
[Codex native changes](../../operations/runner-update-and-rollback.md#codex-native-changes).
