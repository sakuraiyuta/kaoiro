---
title: Runner OOM policy evidence
description: Measured systemd reactions to one OOM kill inside the runner unit under OOMPolicy=stop and continue, with stand-in processes, on one host.
status: recorded
last_updated: 2026-12-13
related: [deployment]
---

# Runner OOM policy evidence

**Measurement record (2026-12-13, Linux 7.0, systemd 255 user instance,
cgroup v2, `systemd-oomd` inactive).** The decision and the alternatives that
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

The documented check was run on the same day, from the commit that adds this
record. Only the unit names were changed. Results:

| `OOMPolicy` | Victim | `Finished with result` | Lines |
|---|---|---|---|
| `continue` (read from the shipped template) | tool | `success` | `tool exited 137`, `sibling exit 0` |
| `continue` | wrapper | `success` | `wrapper exited 137`, `orphan exit 0`, `sibling exit 0` |
| `continue` | runner | `signal` | — |
| `stop` | tool | `oom-kill` | `tool exited 137`, and no `sibling exit 0` |

Every run also logged the unit's
`A process of this unit has been killed by the OOM killer.` line.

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
