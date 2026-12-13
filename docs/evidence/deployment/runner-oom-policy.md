---
title: Runner OOM policy evidence
description: Measured systemd reactions to one OOM kill inside the runner unit under OOMPolicy=stop and continue, with stand-in processes, on one host.
status: recorded
last_updated: 2026-12-14
related: [deployment]
---

# Runner OOM policy evidence

**Measurement record (2026-12-13 and 2026-12-14, Linux 7.0, systemd 255 user
instance, cgroup v2, `systemd-oomd` inactive).** The decision and the alternatives that
were measured but not shipped (per-wrapper scopes, `BindsTo=`, delegated
sub-cgroups) are in
[issue #1571](https://github.com/sakuraiyuta/kaoiro/issues/1571).
[Out-of-memory kills](../../operations/runner-install.md#out-of-memory-kills)
rests on these observations. Re-measure with the
[OOM policy check](../../operations/runner-service-verification.md#oom-policy)
when the host or the systemd major version changes.

## Setup

- **Stand-ins, not the real runner.** A bash "runner" runs as a transient
  `systemd-run --user` service and starts two bash "wrappers". Each wrapper
  starts an "engine" child that writes a heartbeat. In each run, one process
  allocates memory until the kernel kills it: a tool child of wrapper 1,
  wrapper 1 itself, or the runner's main process.
- **Limits.** The service had `MemoryMax=192M`, `MemorySwapMax=0` and
  `RuntimeMaxSec=40`, with an outer `timeout 120`. Every kill was
  cgroup-local (`CONSTRAINT_MEMCG`). The probe units had no `Restart=`.
- **Judgement per run.** Each run was judged on four points, in order:
  1. The kernel's `Killed process` PID equals the intended victim's PID.
  2. The runner's PID is the same in every runner log line.
  3. Whether the sibling wrapper logged all 15 heartbeats and `exit 0`.
  4. The unit state.

## Results

One run per row. Each run had exactly one kernel kill, and in each run the
killed PID was the intended victim.

| `OOMPolicy` | Victim | Unit | Sibling wrapper | Other |
|---|---|---|---|---|
| `stop` (negative control) | tool child | failed, `oom-kill` | stopped within 1 s | the whole unit stopped |
| `stop` | wrapper | failed, `oom-kill` | stopped | the victim's engine stopped with the unit |
| `stop` | runner | failed, `oom-kill` | stopped | — |
| `continue` | tool child | stayed active | all heartbeats, `exit 0` | the tool's parent saw 137 and ran to the end |
| `continue` | wrapper | stayed active | all heartbeats, `exit 0` | the runner saw 137; the victim's engine ran to the end inside the cgroup (the known limit) |
| `continue` | runner | failed, `signal` | stopped | `KillMode=control-group` stopped every wrapper |

## Documented check (2026-12-14)

The [OOM policy check](../../operations/runner-service-verification.md#oom-policy)
was run as written, from the commit that last changed it. Only the unit names
were changed.

| Probe | `Finished with result` | Lines |
|---|---|---|
| `continue` (read from the shipped template), tool | `success` | `tool exited 137`, `sibling exit 0` |
| `continue`, wrapper | `success` | `wrapper exited 137`, `orphan exit 0`, `sibling exit 0` |
| `continue`, runner | `signal` | no `sibling exit 0` |
| `stop`, tool | `oom-kill` | no `tool exited`, no `sibling exit 0` |

Every probe logged the unit's
`A process of this unit has been killed by the OOM killer.` line. No probe
printed `limit check failed` or `eat: not killed`.

## Implementation checks of the procedure (2026-12-14)

These checks are not part of the published block. They used the same block
and its `body.sh`. Unless noted, they also used the same unit limits
(`MemoryMax=192M`, `MemorySwapMax=0`, `RuntimeMaxSec=60`).

- **Limit check refuses before allocating.** `body.sh` was run alone in a
  unit with an expected limit of 100 MiB. It printed
  `limit check failed: memory.max=201326592 memory.swap.max=0 (expected 104857600 and 0); not allocating`,
  and the unit finished with `exit-code` (status 2) after 5 ms. The unit
  logged no OOM killer line.
- **The block stops before any unit is created**, with exit 1, in each of
  three cases:
  - With `TMPDIR` pointing at a missing directory, `mktemp` failed.
  - With the headroom threshold raised in a copy, the block printed
    `less than 2 GiB of memory available; not running`.
  - Outside a checkout, `sed` reported the missing template, and the block
    printed `no OOMPolicy line in the template`.
- **Bound of one allocation.** This is the one exception to the limits
  above. The procedure's `eat` loop, with the 192 MiB expectation, was run
  in a unit capped at `MemoryMax=1G` and `MemorySwapMax=0`. It was not killed
  and stopped by itself at a 256 MiB string. The process peak was
  `VmHWM: 658952 kB`.

## Limits

- The processes were bash stand-ins, not the real runner, wrappers or engine
  CLIs. Two things were not measured: how each engine reports a killed tool
  command, and how the real supervisor's relaunch orders against a killed
  wrapper's old processes.
- Only cgroup-local OOM kills were measured. A host-wide OOM was not
  reproduced on a shared host. In the incident behind
  [issue #1571](https://github.com/sakuraiyuta/kaoiro/issues/1571), systemd
  handled a host-wide kill with the same unit-level journal line, followed by
  the `stop` outcome.
- One host and one systemd version.
