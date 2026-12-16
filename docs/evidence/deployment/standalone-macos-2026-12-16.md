---
title: Apple silicon trial environment on 2026-12-16
description: >-
  Identify the container runtime and separate the host and Linux
  preflight checks from evidence of a macOS container run.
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

## Remaining checks

The Mac container mount, pinned engine sandboxes, login persistence,
agent exchange and downloaded launcher interaction still need separate
measurements. The Linux rehearsal supplies no evidence for those checks.
