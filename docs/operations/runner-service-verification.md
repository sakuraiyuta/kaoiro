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
disposable units only, never the production runner. Each probe unit has its
own memory limit and no swap, so every OOM kill stays inside the probe unit
and never becomes a host-wide OOM. Never run `body.sh` outside such a unit.

Run it from a kaoiro checkout. It reads the policy from the shipped template,
so it checks the shipped value rather than a copy.

```sh
policy=$(sed -n 's/^OOMPolicy=//p' runner/deploy/kaoiro-runner.service)
probe_dir=$(mktemp -d)
cat > "$probe_dir/body.sh" <<'EOF'
#!/bin/bash
# $1 = victim: tool | wrapper | runner. The victim grows until the kernel
# kills it; the sibling stands for another agent.
eat() { s=x; while :; do s=$s$s; done; }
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
    -p OOMPolicy="$1" /bin/bash "$probe_dir/body.sh" "$2" 2>&1 \
    | grep -E '^Finished with result|^(tool|wrapper) exited|^(sibling|orphan) exit 0'
  journalctl --user -u "$unit" --since "$since" -o cat --no-pager \
    | grep -F 'killed by the OOM killer'
}
probe "$policy" tool
probe "$policy" wrapper
probe "$policy" runner
probe stop tool    # negative control: today's default
rm -r "$probe_dir"
```

Expected output, per probe:

| Probe | `Finished with result` | Other lines |
|---|---|---|
| `continue`, tool | `success` | `tool exited 137`, `sibling exit 0`, the OOM killer line |
| `continue`, wrapper | `success` | `wrapper exited 137`, `orphan exit 0` (the [known limit](runner-install.md#out-of-memory-kills)), `sibling exit 0`, the OOM killer line |
| `continue`, runner | `signal` | the OOM killer line; no `sibling exit 0` |
| `stop`, tool | `oom-kill` | the OOM killer line; no `sibling exit 0` (`tool exited 137` may print before the unit stops) |

If the negative control does not end in `oom-kill`, the probe did not cause
an OOM kill, and the other rows prove nothing. If a probe hits the
`timeout`, run `systemctl --user stop kaoiro-oom-probe-<victim>-<policy>`.

## See Also

- [Runner update and rollback](runner-update-and-rollback.md).
- [Runner OOM policy](../evidence/deployment/runner-oom-policy.md) -- the dated measurement behind the OOM policy check.
- [Runner service isolation](../evidence/deployment/runner-service-isolation.md) -- the dated measurement this procedure produced.
- [Runner install and distribution](runner-install.md#antigravity-presence-check-and-version-reporting).
