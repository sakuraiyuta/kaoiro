---
title: Apple silicon trial environment on 2026-12-16
description: >-
  Measure non-root sharing and offline arm64 CLI startup on OrbStack.
  Docker Desktop remains the target for the first Mac release.
status: recorded
last_updated: 2026-12-16
related: [deployment]
---

# Apple silicon trial environment on 2026-12-16

[Issue #1627](https://github.com/sakuraiyuta/kaoiro/issues/1627)
informs the [standalone design](https://github.com/sakuraiyuta/kaoiro/issues/1628).
The active Docker endpoint belongs to OrbStack. Results from this
endpoint do not establish Docker Desktop compatibility.

## Runtime identification

| Probe | Observed |
| --- | --- |
| `sw_vers -productVersion` and `uname -m` | macOS 26.5.2, arm64 |
| Application bundle version | OrbStack 2.2.5 |
| Docker API `GET /info` | OrbStack, Linux, aarch64, Engine 29.8.2 |
| Docker API `GET /version` | API 1.56, linux/arm64 |

The probes used the active local Unix socket. No application was
installed or reconfigured. A private directory created with a 077
umask had mode 0700. Writing and reading a unique file there succeeded.
Its mode was 0600, and it was removed. This checks the host filesystem
only.

## Linux rehearsal of the shared-folder payload

Reference checkout `091768b0dc10f3ea3d481c448850d7a8ffcc5bd0`.
The check ran as a non-root user in an isolated Linux x86_64 container
on kernel 6.8.0-147-generic. No engine sign-in or model call was used.

1. In a fresh working directory write `kaoiro-1627-read` to `input`.
2. Require a nonzero user ID, the expected contents and no existing
   `output`. With a 077 umask and no clobbering, write
   `kaoiro-1627-write` to `output`. Read it back and check ownership.
3. Both files had mode 0600 and the same non-root owner and group.
   Remove the output, replace the input with `wrong` and run again.
   The check stopped at the input comparison with exit 19 and created
   no output.

This exercises the payload only. The Linux launcher supplies a writable
working directory. It does not exercise macOS file sharing.

## OrbStack reference measurements

The operator retained Docker Desktop as the first Mac target on
2026-12-16. These observations do not satisfy its acceptance checks.

Use a local Linux arm64 `node:20-alpine` image (Node 20.19.3, musl).
The image ID was
`sha256:2c8eb1b9b539788194b7b842c0a49f889576a48e4b7097bc4cdb6fb4abbb4773`.
Run as the host's non-root UID and GID with a read-only root filesystem,
no network, no image pulls and automatic removal on exit. The kernel
reported `7.2.12-orbstack-00394-gbecdd6130068` and `aarch64`.

### Shared folder

Bind only a fresh private directory to `/work`. Drop all capabilities
and set no-new-privileges. Repeat the Linux payload with the input
created on the Mac. The container read it and the Mac read the output.
Both files had mode 0600 and matched the caller's UID and GID on
both sides. The same payload with the mount read-only failed to create
the output (read-only filesystem, exit 1). With a writable mount and
the wrong input it exited 19. Neither refusal left an output file.
The first probe expected exit 2 for the read-only case. The repeat
checked the filesystem error and the missing output instead.

### Pinned command-line tools

Verify the Linux arm64 Codex 0.177.4 and Claude Agent SDK 0.3.347
musl packages against the lockfile at the reference checkout above.
Mount the executables read-only, preserving the Codex package layout
for `bin/codex` and `codex-resources/bwrap`. Use private tmpfs mounts
for temporary files, the home directory and the test workspace.
The version commands reported Codex 0.177.4 and Claude Code 2.1.347.
The Codex executable SHA-256 was
`8258eb0e4ebc1e36afd199f9f043b3b7c81fd3bbd164f497838d5a3c0566c8a5`.

An initial attempt with only the Codex executable lacked bubblewrap.
After restoring the bundled helper and using a home outside `/tmp`,
its version check succeeded. From a fresh workspace, first verify direct
shell writes there and in a writable sibling directory. Then run
`codex sandbox -c 'sandbox_mode="workspace-write"' --` with a shell
that prints an entry marker and attempts both writes.

| Container settings | Direct writes | Sandbox result |
| --- | --- | --- |
| Default security profiles | Both succeeded | Namespace creation refused |
| Also drop all capabilities and set no-new-privileges | Both succeeded | Same refusal |

In both runs seccomp mode was 2 and the effective capability mask was
zero. The bundled helper reported a namespace permission error (exit 1)
before the shell printed its entry marker. Neither file appeared.
This measures a startup failure. It cannot establish write isolation
or identify the exact policy responsible. No confinement was relaxed.

All test containers and staged files were removed. No engine credentials,
model calls, existing container changes or application installs were used.

## Remaining checks

Docker Desktop still needs its own run. The Claude Code version probe
does not test its sandbox. Both wrappers, login persistence, agent
exchange and downloaded launcher interaction remain unmeasured here.
