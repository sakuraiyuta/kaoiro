---
title: Runner unit reload evidence
description: Measured systemd 255 behaviour that kaoiro-runner-unit.sh relies on when it replaces the runner's user unit, with disposable units on one host.
status: recorded
last_updated: 2026-12-14
related: [deployment]
---

# Runner unit reload evidence

**Measurement record (2026-12-14, Linux 7.0, systemd 255 user instance,
cgroup v2).** The design and the decisions are in
[issue #1573](https://github.com/sakuraiyuta/kaoiro/issues/1573).
[Unit refresh](../../operations/runner-update-and-rollback.md#unit-refresh)
and `runner/deploy/kaoiro-runner-unit.sh` rest on these observations.
Re-measure when the host or the systemd major version changes.

## Setup

- **Disposable units only.** Each probe wrote its own unit file into
  `~/.config/systemd/user/` under a random `sakura1573-*` name, and removed it
  afterwards. The runner's own unit and its drop-ins were not touched.
- **Pending reloads.** A reload loads every unit whose file changed on disk,
  so a probe should start only when no loaded unit has
  `NeedDaemonReload=yes`. The check made by hand before this run did not
  work: without `--`, `systemctl` parsed the unit `-.mount` as an option and
  failed, and its empty output was misread as "none pending". Whether
  another unit had pending changes before the run is therefore unknown. The
  runner's own unit, read alone, had `NeedDaemonReload=no` before and after.
  A working check passes `--` and must read every listed unit:

  ```sh
  systemctl --user list-units --all --no-legend --plain | awk '{print $1}' |
    xargs systemctl --user show -p Id -p NeedDaemonReload -- |
    grep -B1 '^NeedDaemonReload=yes'
  ```

  It must print nothing, and the same command without the `grep` must print
  one `Id=` line per listed unit.
- **Stand-in service.** `ExecStart=/bin/sh <probe>/body.sh` with
  `MemoryMax=64M`, `MemorySwapMax=0` and `RuntimeMaxSec=90`. On a trigger
  file, the body starts `python3` allocating 512 MiB, so the OOM kill stays
  inside the unit's own cgroup, then sleeps.
- **Replacing a file.** Every unit file was written to a temp file in the same
  directory and renamed into place, as the tool does.

## Results

| Probe | Observed |
|---|---|
| Control: `OOMPolicy=stop`, OOM in a child | unit `failed`, result `oom-kill` |
| File replaced while running (`stop` to `continue`), then `daemon-reload` | before the reload: `NeedDaemonReload=yes`, `OOMPolicy=stop`. After it (exit 0): `OOMPolicy=continue`, `NeedDaemonReload=no`, same MainPID. Then the OOM: child exit 137, `memory.events` `oom_kill 1`, unit still `active`, same MainPID |
| Same file change, `restart` without a reload | systemctl warns that the unit changed on disk; the restarted service still has `OOMPolicy=stop`, and the OOM fails it (`oom-kill`) |
| Unit without `ExecStart=` replaced in while running, then `daemon-reload` | reload exit 0; `LoadState=bad-setting`; the service keeps running with the same MainPID. Putting the old file back and reloading gives `LoadState=loaded` |
| `OOMPolicy=bogus`, then `daemon-reload` | reload exit 0; `LoadState=loaded`; `OOMPolicy` stays at the default `stop` |
| `systemctl --user daemon-reload` with the bus unreachable | exit 1 ("Failed to connect to bus"); the manager keeps the old configuration (`NeedDaemonReload=yes`) |
| Old file put back with `cp -p` (mtime kept), no reload | `NeedDaemonReload=no` again. With plain `cp` (new mtime) it stays `yes` until a reload |
| Unit file that is a symlink | `FragmentPath` reports the symlink's own path, not its target |
| Unit that does not exist | `LoadState=not-found`, empty `FragmentPath`, `is-active` prints `inactive` |
| Transient service during `daemon-reload` | keeps running with the same MainPID |

A read-only `systemctl --user show -p ExecStart` on a running service prints
run-time fields (`start_time`, `stop_time`, `pid`, `code`, `status`) after
`path`, `argv[]` and `ignore_errors`.

## Live check of the tool

The real `kaoiro-runner-unit.sh` ran against a disposable service with a
temporary install root. It held three releases: A, the shipped template with
`OOMPolicy=stop`; B, the shipped template; C, the shipped template without
`ExecStart=`. A stand-in launch script ran `exec sleep 120`.

| Step | Observed |
|---|---|
| A's render installed, reloaded and started | `OOMPolicy=stop`, running |
| B's tool while the service runs | exit 0; stdout is the backup path; the unit equals B's render; `OOMPolicy=continue`, `LoadState=loaded`, `NeedDaemonReload=no`; same MainPID |
| C's tool (no `ExecStart=`) | exit 70 with "the new unit did not load (LoadState=bad-setting)" and "the previous unit is restored and loaded"; the unit is byte-identical to B's render; loaded again; same MainPID |
| A line appended to the unit, reloaded, then A's tool | exit 78 ("may carry local edits"); the unit's SHA-256 unchanged |

The recorded `ExecStart` stopped at `ignore_errors=no`, without the
run-time fields. The runner's own unit read `LoadState=loaded`,
`NeedDaemonReload=no` and the same `OOMPolicy` and MainPID before and after.
The pending-reload check before each step had the defect described under
Setup, so it did not check anything. A working check run afterwards read
all listed units and found none pending.

## What the tool takes from this

- The reload comes before the update's start, because a restart without one
  keeps the old settings.
- A reload's exit status does not show that the unit loaded, so the tool
  reads `LoadState`, `NeedDaemonReload`, `FragmentPath` and `ExecStart` back
  afterwards.
- An invalid value that systemd ignores does not show in `LoadState`. The
  operator's check after a rollout reads the effective value.
- `FragmentPath` does not reveal a symlinked unit, so the tool tests the file
  itself.
- The tool's own reload does not stop the detached update unit it runs in.
- A backup put back with `cp -p` agrees with the loaded configuration even if
  no reload follows.
- Snapshots of the effective values drop `ExecStart`'s run-time fields.

## Not measured

- macOS (launchd).
- A reload that fails inside the manager, as opposed to the client-side
  failure above.
- The unit on runner hosts other than the measured one.
