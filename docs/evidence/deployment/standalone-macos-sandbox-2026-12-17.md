---
title: Codex sandbox checks on Apple silicon
description: Compare Docker defaults with a runner-only seccomp candidate.
status: recorded
last_updated: 2026-12-17
related: [deployment]
---

# Codex sandbox checks on Apple silicon

Measured 2026-12-17 for the permission review in
[issue #1631](https://github.com/sakuraiyuta/kaoiro/issues/1631).
Repeat these checks when changing the versions or filter.
[ADR-0085 of that day](https://github.com/sakuraiyuta/kaoiro/blob/120510305fadafbacade029928db4a96eb227873/docs/adr/0085-standalone-trial.md#sandbox-limits)
required separate approval before offering the option. The operator later
[dropped it](../../adr/0085-standalone-trial.md#codex-without-its-command-sandbox).

## Target

- Docker Desktop 4.103.0 (249122), Engine 29.10.2, Compose 5.8.1,
  Linux 7.0.14-linuxkit arm64, Node 24.24.0.
- [Runner image source](https://github.com/sakuraiyuta/kaoiro/tree/21e35d448ee0857438d68a9534541848376bac6e/standalone/runner)
  with the [tagged bundle](https://github.com/sakuraiyuta/kaoiro/tree/ef7c9b6aa1c4ed87d8d2911b414c04311ce78eb9).
  Image ID `sha256:0191756c7859b5cbd0ad581887d44921ba53a77010ae8e7c2d9fd63887774a19`.
- [Moby seccomp/v0.3.0](https://github.com/moby/profiles/blob/seccomp/v0.3.0/seccomp/default.json)
  SHA-256 `6416b47770785a41ac59073cdc77d9fe98517df2799dc83ef207e622de3053f6`.
  Append one rule with `names` in the order `clone`, `unshare`, `mount`,
  `umount2`, `pivot_root`, then `action` set to `SCMP_ACT_ALLOW`.
  Two-space JSON with a final LF gave
  `5349b39e7c0733daaa9634b22edcce8bab65a87c884b869ada252ddd0a85c493`.

## Independent denial

Use five disposable non-root containers with read-only roots, no
volumes and no network. Query only the
[capability array length](https://github.com/torvalds/linux/blob/v7.0/security/keys/keyctl.c#L1854-L1869)
with `keyctl(31, 0, 0, 0, 0)`. The two controls added permission
for those exact arguments to the indicated filter.

| Filter | Ordinary process | After creating a user namespace |
| --- | --- | --- |
| Docker default | EPERM | Untested |
| Published default | EPERM | Untested |
| Candidate | EPERM | EPERM |
| Published default with query | Positive length | Untested |
| Candidate with query | Positive length | Positive length |

Requiring a positive length under the Docker default failed (exit 1).
This checks one denial. The extra query permission belongs only to the
[isolated controls](https://github.com/sakuraiyuta/kaoiro/issues/1631#issuecomment-7796707310).

## Wrapper and CLI

Acquire Codex 0.177.4 with the bundle installer under Docker defaults.
Mount that dedicated volume read-only and check the SHA-256 values.

- Codex `8258eb0e4ebc1e36afd199f9f043b3b7c81fd3bbd164f497838d5a3c0566c8a5`
- bwrap `0d784834f1674ff02aee25b42f2cbcfd27c5305863806cd6475d0eac8e33c378`

Use two non-root services on an internal Compose network with no
published port. Replace the server with a TCP listener. Run the
packaged `wrapper codex run` in the other container with a fresh home,
[Phoenix fixture](../../../runner/test/fixtures/phoenix_loopback.ts)
and local Responses fixture. Request one shell command with
`workspace-write` and command networking off. Check for a start marker,
a result file in an empty Mac bind and a write to a separate file in
`/var/tmp`. Try the loopback listener and the server's bridge address on
port 4000. Count connections at each listener. Before each wrapper run,
the command outside Codex wrote in both locations and reached both
listeners. Remove the files and confirm absence before testing Codex.

| Docker filter | Started | Mac bind | Other file | Loopback | Server |
| --- | --- | --- | --- | --- | --- |
| Default | No | Absent | Absent | Not attempted | Not attempted |
| Candidate | Yes | Written | EROFS | EPERM | EPERM |

Each listener recorded just the direct connection in each run.
The Mac result file belonged to the host user. The simulated final
answer succeeded in both runs, including the one without a start marker.
The wrapper test did not isolate the cause of that startup failure.

In each runner container, use a separate exec process to run the same
CLI's `sandbox` subcommand with workspace write access. Use two writable
directories in `/var/tmp` and first check both writes directly.
Under defaults bwrap reported a namespace error before the command
started (exit 1). With the candidate the command started, wrote inside
its workspace and failed on the other write (shell exit 2, read-only).

Both runs had matching capability masks, zero effective capabilities,
`NoNewPrivs` 0 and seccomp mode 2. A zero-size `clone3` call returned
errno 38 and `setns` with an invalid descriptor returned errno 1 in both.
These results cover only those arguments and the two local listeners.
They establish no general network or filesystem guarantee. No real
account, launcher, agent registration or Desktop restart was involved.
