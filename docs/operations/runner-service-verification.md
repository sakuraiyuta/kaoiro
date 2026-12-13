---
title: Runner service verification
description: Manual self-tests on real systemd. One proves systemd-run --no-block starts the runner update in a separate cgroup from its caller, so stopping the runner does not kill an in-flight --detach update. The other re-checks that one OOM kill inside the runner unit does not stop it.
status: accepted
last_updated: 2026-12-13
related: [deployment]
---

# Runner service verification

## 4.6.4 What tests do not guarantee (verify once on real hardware)

Deterministic tests pin the arguments passed by the update script to `systemd-run`
(`--user` / `--no-block` / a dedicated unit name / **no `--scope`** / no `PartOf` /
an absolute updater path) and worker ordering (stop → switch → start, with
rejections that can be decided before stopping handled before the stop).

**Tests do not pin systemd's behavior that `systemd-run --user --no-block` starts
the unit in a cgroup separate from the caller.** Testing it requires sharing the
host user-systemd instance, which has the active runner. Therefore **an operator
checks once on real hardware**, but **never use the production runner**; a
disposable probe unit is sufficient.

```sh
# 1. Create a caller unit and queue a worker from inside it in the same form as the updater
rm -f "$HOME/kaoiro-selftest.sentinel"
systemd-run --user --unit=kaoiro-selftest-caller \
  --description='kaoiro #229 self-stop probe (caller)' \
  /bin/sh -c 'systemd-run --user --no-block \
      --unit=kaoiro-selftest-worker \
      -- /bin/sh -c "sleep 20; date > $HOME/kaoiro-selftest.sentinel"; \
    sleep 300'

# 2. Confirm that the cgroups of the two units are separate (the key property)
systemctl --user show -p ControlGroup --value kaoiro-selftest-caller.service
systemctl --user show -p ControlGroup --value kaoiro-selftest-worker.service
# -> Must be different values. If identical, stopping the caller would kill the worker too

# 3. Stop the caller (KillMode=control-group kills the caller's cgroup, matching production runner stop mechanism)
systemctl --user stop kaoiro-selftest-caller.service

# 4. Confirm the worker finishes to completion
sleep 25
cat "$HOME/kaoiro-selftest.sentinel"          # Must contain timestamp
systemctl --user show -p Result --value kaoiro-selftest-worker.service
# -> success

# 5. Cleanup
systemctl --user reset-failed kaoiro-selftest-caller.service \
  kaoiro-selftest-worker.service 2>/dev/null || true
rm -f "$HOME/kaoiro-selftest.sentinel"
```

Step (2) proves a separate cgroup and (4) proves completion after stopping the
caller. These are the prerequisites for `kaoiro-runner-update.sh --detach`; the
argv contract tests above ensure it starts in the same form. **Neither the
production runner service nor the `kaoiro-runner-update` unit is touched**, so run
this check at any time.

For hosts with Antigravity enabled, also verify in the live service journal
(`journalctl --user -u kaoiro-runner`) that `runner: antigravity agy version <version>`
is emitted and matches `agy --version`, confirming CLI resolution and version
reporting (`antigravity_cli_version`) succeed without warnings.

## OOM policy

The runner unit sets `OOMPolicy=continue`
([behaviour and known limits](runner-install.md#out-of-memory-kills)). Re-run
this check when the host or the systemd major version changes. It uses
disposable units only, never the production runner.

Each probe unit is started with `MemoryMax=192M` and `MemorySwapMax=0`, but
the requested limits are not trusted on their own:

- In every probe, before it allocates anything, `body.sh` reads its own
  cgroup's effective `memory.max` and `memory.swap.max`. If either is
  missing or differs from the expected value (`201326592` and `0`), it
  prints the values and exits 2 without allocating. This refusal does not
  stop the block: the next probe starts and repeats the check. The refusal
  was verified separately
  ([evidence](../evidence/deployment/runner-oom-policy.md)).
- The allocation is bounded. It stops after the first size above the
  expected limit, whether or not it was killed. Without a working limit, one
  allocation peaked at about 650 MiB
  ([evidence](../evidence/deployment/runner-oom-policy.md)).
- The block itself stops before any probe, with exit 1, in three cases:
  less than 2 GiB of memory is available, the template has no `OOMPolicy`
  line, or it cannot create its working files.

Run it only on a host with that headroom, and never run `body.sh` outside a
probe unit.

Run it from a kaoiro checkout. It reads the policy from the shipped template,
so it checks the shipped value rather than a copy. The block runs in a
subshell, so the stops above end the block without closing your shell.
Nothing in the block judges the results. Read every probe's output yourself
against the table below. The output is not filtered.

```sh
(
avail_kb=$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)
if [ "${avail_kb:-0}" -lt 2097152 ]; then
  echo "less than 2 GiB of memory available; not running" >&2; exit 1
fi
policy=$(sed -n 's/^OOMPolicy=//p' runner/deploy/kaoiro-runner.service)
[ -n "$policy" ] || { echo "no OOMPolicy line in the template" >&2; exit 1; }
probe_dir=$(mktemp -d) || exit 1
trap 'rm -r -- "$probe_dir"' EXIT
cat > "$probe_dir/body.sh" <<'EOF' || exit 1
#!/bin/bash
# $1 = victim: tool | wrapper | runner. $2 = expected memory.max in bytes.
# The victim grows until the kernel kills it; the sibling stands for
# another agent.
limit=$2
cg=/sys/fs/cgroup$(sed -n 's/^0:://p' /proc/self/cgroup)
max=$(cat "$cg/memory.max") swap=$(cat "$cg/memory.swap.max")
if [ "$max" != "$limit" ] || [ "$swap" != 0 ]; then
  echo "limit check failed: memory.max=$max memory.swap.max=$swap" \
    "(expected $limit and 0); not allocating"
  exit 2
fi
# Bounded: stops after the first size above the limit, killed or not.
eat() {
  s=x; while [ ${#s} -le "$limit" ]; do s=$s$s; done
  echo "eat: not killed"
}
(for i in $(seq 15); do sleep 1; done; echo "sibling exit 0") &
case $1 in
  tool) (sleep 2; eat) & wait $!; echo "tool exited $?" ;;
  wrapper)
    ( (for i in $(seq 10); do sleep 1; done; echo "orphan exit 0") &
      sleep 2; eat ) &
    wait $!; echo "wrapper exited $?" ;;
  runner) sleep 2; eat ;;
esac
wait
EOF
probe() {  # $1 = OOMPolicy, $2 = victim
  unit="kaoiro-oom-probe-$2-$1"; since=$(date '+%Y-%m-%d %H:%M:%S')
  timeout 120 systemd-run --user --wait --pipe --collect --unit="$unit" \
    -p MemoryMax=192M -p MemorySwapMax=0 -p RuntimeMaxSec=60 \
    -p OOMPolicy="$1" /bin/bash "$probe_dir/body.sh" "$2" 201326592
  journalctl --user -u "$unit" --since "$since" -o cat --no-pager \
    | grep -F 'killed by the OOM killer'
}
probe "$policy" tool
probe "$policy" wrapper
probe "$policy" runner
probe stop tool    # negative control: today's default
)
```

Expected output, per probe. The lines named here appear among the unit's
other output; compare them by eye.

| Probe | `Finished with result` | Lines |
|---|---|---|
| `continue`, tool | `success` | `tool exited 137`, `sibling exit 0`, the OOM killer line |
| `continue`, wrapper | `success` | `wrapper exited 137`, `orphan exit 0` (the [known limit](runner-install.md#out-of-memory-kills)), `sibling exit 0`, the OOM killer line |
| `continue`, runner | `signal` | the OOM killer line; no `sibling exit 0` |
| `stop`, tool | `oom-kill` | the OOM killer line; no `sibling exit 0` (`tool exited 137` may print before the unit stops) |

How to read a run that does not match:

- A `limit check failed` line means that probe did not allocate, because
  its unit's effective limits were not the expected ones. On this host the
  rows prove nothing; find out why before running the block again.
- An `eat: not killed` line means the limit did not stop that allocation,
  and that row proves nothing.
- If the negative control does not end in `oom-kill`, the probe did not cause
  an OOM kill, and the other rows prove nothing.
- If a probe hits the `timeout`, run
  `systemctl --user stop kaoiro-oom-probe-<victim>-<policy>`.

## See Also

- [Runner update and rollback](runner-update-and-rollback.md).
- [Runner OOM policy](../evidence/deployment/runner-oom-policy.md) -- the dated measurement behind the OOM policy check.
- [Runner service isolation](../evidence/deployment/runner-service-isolation.md) -- the dated measurement this procedure produced.
- [Runner install and distribution](runner-install.md#antigravity-presence-check-and-version-reporting).
