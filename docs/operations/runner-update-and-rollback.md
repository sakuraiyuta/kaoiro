---
title: Runner update and rollback
description: The runner-side steps interleaved with a server update, migrating a checkout-direct host to the release profile, and subsequent release-profile updates and rollback.
status: accepted
last_updated: 2026-12-19
related: [deployment]
---

# Runner update and rollback

The normative reference for why each step is shaped this way is
[Multi-host deployment architecture](../architecture/deployment.md). Release
layout and the activation contract are in
[Runner artifacts](../reference/deployment/runner-artifacts.md); the
self-test verification procedure and its dated measurement are in
[Runner service verification](runner-service-verification.md) and
[Runner service isolation](../evidence/deployment/runner-service-isolation.md).
This page covers the runner side; the interleaved server-side steps are in
[Server update and rollback](server-update-and-rollback.md).

Automatic update and rollback are supported only on Linux with systemd. On macOS,
the runner is supported for the initial install only; see
[Running as a service (systemd / launchd)](runner-install.md#running-as-a-service-systemd--launchd).

A change that can stop the fleet from starting or every agent's turns from
completing (the runner's start path, the wrapper's turn lifecycle) follows
[High-risk change release](high-risk-change-release.md) first: it adds a
production-shape start check and fleet restoration procedure, and it links back
here for the update and rollback commands.

## Engine acquisition

Bootstrap and update install the candidate release, then acquire the enabled
Claude and Codex pins before switching. Update does this before stopping the
runner. When the configuration file is absent acquisition is skipped; an
unreadable or invalid file fails the operation. An acquisition failure leaves
the current release running, and a later update can retry. An already acquired
pin needs no network request; a missing pin requires access to the npm registry.
Acquisition has no timeout: if the registry stalls, update waits before
stopping the runner; [end the update](#ending-an-update-early) to stop waiting.

Managed engine behavior depends on the release and operation.

| Tool and operation | If a managed pin is missing |
| --- | --- |
| Old-layout runner, wrapper spawn or Claude catalog probe | Uses the release tree's bundled engine. |
| Bundled runner, wrapper spawn | Fails when the required managed engine is missing from the store. |
| Bundled runner, Claude catalog probe | Fails when its Claude pin is missing from the store. |
| Update with acquisition | Fetches the candidate's enabled pins before stopping the service. A failed download leaves the current release running. |
| Bootstrap with acquisition | Fetches enabled pins before the first switch. A failed download prevents activation. |
| `switch` | Changes the selected release without acquisition. |
| `--rollback` | Restores the previous release link without acquisition. Its next managed spawn needs that release's pin in the store. |
| Runner restart that enables an engine | Does not acquire pins. Fetch the newly enabled pin before launching that engine from a bundled release. |

For old-layout releases, the switch guard hashes the binary inside the
release. For bundled releases it compares the recorded native identity.
Acquisition verifies the acquired binary against the release's record.
The switch guard does not rehash the store after acquisition.

The updater executes the **candidate's** `deploy/kaoiro-runner-engines.sh`.
For an already retained release, `switch` and `--rollback` do not require that
script. To reinstall an older tarball, use its own tools or
`kaoiro-runner-install.sh` followed by `kaoiro-runner-switch.sh`.
For a bundled tarball, follow [Re-acquire an engine pin](#re-acquire-an-engine-pin)
after switching to confirm its pins are present before launching its engines.

For host configuration edits, [drain, restart and restore the host](../reference/configuration/runner.md#applying-host-configuration).
For a startup-risk runner release, follow the [high-risk release procedure](high-risk-change-release.md).
Every supervised engine is affected. Use plain shell as the standby.

### Re-acquire an engine pin

On the runner host, apply the intended `capabilities` before acquisition.
When repairing a damaged version, remove only that version's store directory
after confirming it is unused by active agents or operations. Keep healthy
pins used by retained rollback targets. From the runner user's shell use
the current release's acquisition tool with the runner's install root:

```sh
"$install_root/current/deploy/kaoiro-runner-engines.sh" \
  install --install-dir "$install_root"
```

The script uses the runner's usual configuration and fetches enabled pins
that are absent. It does not restart the service or change either release
link. Confirm the expected pin is present before launching the engine.
The engine store is not pruned automatically. See the
[engine store contract](../reference/configuration/runner.md#engine-store).

## Build identity preconditions

Forward production updates require an exact completed landing tag or schema-2
release tag ([Release tags](build-identity-and-release-tags.md#release-tags)); `--from-repo`
builds use `--require-tagged` by default. Tagged and `untagged` candidates also
check the current server's advertised `build_identity_formats` before stopping
the old unit. A failed check leaves the old runner running. Updater success uses
`--version --json` with the 40-character SHA, never the seven-character label.
After stripping trailing newlines, an empty or multiline reply fails the
update. A failed launcher also fails it, regardless of output.
Only a successful single line that does not begin with `{` can select
legacy file attestation. The archive ID and build-info JSON must agree
with the expected revision. A failed JSON check cannot select this fallback.
This probe starts the launcher separately. Verify the connected runner too.

Detached enqueue is not completion. Record the actual worker result, registered
identity and required Codex acceptance using the
[deployment completion checks](build-identity-and-release-tags.md#deployment-completion-and-legacy-descriptors).

Legacy descriptors are ignored without warning; see
[legacy descriptor handling](build-identity-and-release-tags.md#deployment-completion-and-legacy-descriptors).

## 4.6 Migrate to the release profile and update thereafter (issue #219)

[ADR-0018](../adr/0018-runner-distribution.md) (revised 2026-08-16) defines
immutable releases with an atomic switch. **The 4.1 in-place-build limit is
removed by this per-host migration, not by merging code.**

**(3) Stop the runner**

> **Do not perform (3) and (4) manually on release-profile hosts.** Run
> `kaoiro-runner-update.sh` from 4.6 once; it builds, expands, stops, switches,
> starts, and verifies without touching the active release. It stops the runner
> only immediately before switching. The following applies to checkout-direct
> hosts.

```sh
systemctl --user stop kaoiro-runner
```

If the stop takes longer than expected, check the runner journal for
`wrapper shutdown deadline reached` and systemd's `final-sigterm` timeout.
See the [runner stop contract](../reference/deployment/runner-artifacts.md#restart-policy-and-exit-codes)
for the application deadline and the service manager's grace periods.

**(4) Advance local to the target and build**

**Always use `--frozen-lockfile`.** If the target changed dependencies, building
with stale `node_modules` fails at runtime.

```sh
git fetch origin && git merge --ff-only <target-sha>
pnpm install --frozen-lockfile
node scripts/with-build-identity.mjs --require-tagged -- sh -c 'pnpm -C wrapper build && pnpm -C runner build'
```

**On failure, follow the server-side [failure handling](server-update-and-rollback.md#44-failure-handling), item (2).**
The server-side transaction from (1)/(2) is untouched — it is still sitting
at `env_consistency_checked`, waiting for `--maintenance-approved`.

**(7) Start the runner**

Skip for release-profile hosts — already started by `kaoiro-runner-update.sh`
in (3)/(4).

```sh
systemctl --user start kaoiro-runner
```

**(2) Runner build failed** (the server-side
[update procedure](server-update-and-rollback.md#43-update-procedure), step 4)

The server has not switched — the old container is still running. **Still
check [failure handling item (0)](server-update-and-rollback.md#44-failure-handling)**:
if the server's own prepare in the
[update procedure](server-update-and-rollback.md#43-update-procedure), steps
(1)/(2), already succeeded,
`latest` points at the new server image regardless of what the runner build
did. The server-side transaction itself is untouched and still waiting at
`env_consistency_checked`; fix the runner build and retry, or abandon this
deploy (in which case also revert the runner build to the old commit/lockfile
before restarting it — there is nothing server-side to undo).

```sh
git checkout <old-sha>
pnpm install --frozen-lockfile
pnpm -C wrapper build && pnpm -C runner build
systemctl --user start kaoiro-runner
```

If that is unavailable, leave the runner stopped. **Do not start it with a
partial `dist`.**

### 4.6.1 Migrate from checkout-direct (operator action, once per host)

**Only step (6) touches the running runner.** Agents disconnect only when it is
restarted there (the warning in [Run as a service](runner-install.md#run-as-a-service) applies).

```sh
# 1. Record current operating state as a baseline for post-migration comparison
systemctl --user show -p ExecStart --value kaoiro-runner
<repo-path>/runner/deploy/kaoiro-runner-launch.sh --version

# 2. Build tarball from repo while runner remains active
cd <repo-path>
git status --porcelain   # Must be empty (dirty checkout appends -dirty to id)
./scripts/build-runner-tarball.sh --require-tagged --target linux-x64

# 3. Install as a release without touching running dist
./runner/deploy/kaoiro-runner-install.sh \
  dist-tarball/kaoiro-runner-<rev>-linux-x64.tar.gz

# 3b. Fetch the release's engine pins (reads the runner configuration)
install_root="${XDG_DATA_HOME:-$HOME/.local/share}/kaoiro"
"$install_root/releases/<release-id>/deploy/kaoiro-runner-engines.sh" \
  install --install-dir "$install_root"

# 4. Create current symlink. Unit still points to old path so no disruption
./runner/deploy/kaoiro-runner-switch.sh <release-id>
```

**5. Retarget the unit's `ExecStart` through `current`.** Run
[4.6.4](#464-re-render-the-unit-by-hand) with its default template. Go on to
step 6 only when its step 5 (read back) is done. If 4.6.4 stops or
restores, do not restart the runner: it keeps running the old path.

```sh
# 6. First stop happens here. All subordinate agents disconnect
systemctl --user restart kaoiro-runner

# 7. Verify
systemctl --user status kaoiro-runner
"$install_root/current/deploy/kaoiro-runner-launch.sh" --version
```

Confirm (7)'s `--version` matches the value recorded in (1) and `status` is
`active (running)`. Rerun the
[connectivity checks](server-update-and-rollback.md#3-connectivity-checks).

**After migration, the repo's `dist` is no longer the live path.** The repo is a
build source; `pnpm -C runner build` does not affect the running runner.

### 4.6.2 Subsequent updates

Advance the repo to the target SHA, then run the update as **one command**.

```sh
install_root="${XDG_DATA_HOME:-$HOME/.local/share}/kaoiro"
git -C <repo-path> fetch origin
git -C <repo-path> merge --ff-only <target-sha>
git -C <repo-path> status --porcelain   # Must be empty
cmp <repo-path>/runner/deploy/kaoiro-runner.service \
  "$install_root/current/deploy/kaoiro-runner.service" &&
  echo "template unchanged"
```

If `template unchanged` is not printed, the unit template may have changed.
Run [4.6.4](#464-re-render-the-unit-by-hand) first, with
`template=<repo-path>/runner/deploy/kaoiro-runner.service`, and run the
update only when its step 5 (read back) is done. `template unchanged`
compares the two release templates only, not
the installed unit. When a release note asks for a unit change, such as
the `OOMPolicy` rollout, run 4.6.4 even if it is printed.

```sh
"$install_root/current/deploy/kaoiro-runner-update.sh" \
  --from-repo <repo-path> --detach
```

It performs build → install → acquire → stop → switch → start → identity check → prune in
order. **Stopping happens only immediately before switching**; build and expansion
never touch the active release. If build or expansion fails, it **never reaches
stop** and the old runner keeps running.

Before preparation, the updater reads `ExecStart`. A failed query stops
the update with exit 70, even if it returned some output. A successful
query without `<install-root>/current/` in its output stops it with 78.
Inspect the effective settings and `systemctl --user cat -- <unit>`
locally. Keep unit contents and arguments out of reports. A wrapping
command can mention the path in an argument. The executable policy is
tracked in [issue #1761](https://github.com/sakuraiyuta/kaoiro/issues/1761).

If the switch fails, the updater tries to start the service once and exits
70. It reports whether the manager accepted that request. Check both
links, service state and registered identity before taking further action.
The switch may already have changed `current`. If the normal start or
identity check fails, the updater prints rollback guidance and exits 70.
Neither failure proceeds to prune.

After a successful start and identity check, the updater takes `.lock.links`
and checks `current`, optional `previous` and the whole release inventory
before deleting anything. Links must name `releases/<id>` and the protected
entries must be real directories. Among valid IDs, the newest `--keep`
directories survive (default 3, by modification time, ascending ASCII ID
on ties). Protected entries count toward that number and survive at any
rank. Other names do not count. An unprotected file or symlink with a
valid ID is skipped with a warning.

**Exit 75 after the starting-service line** means the updater did not undo
the switch.
The updater prints neither a success ID nor a rollback command. Check
the registered identity, service state and both links before deciding
what to do. Record only verified rollback targets on the recovery card.

- A link lock or inventory failure skips pruning entirely. If `current`
  changed to another valid ID, compare the observed and expected targets
  in the diagnostic. Resolve the conflict or read failure before retrying.
  With a valid `current`, switching to a different release can replace
  a broken `previous`. A same-ID switch does not repair it. Recheck both
  links and escalate if unresolved.
- A removal failure stops further deletions. Earlier removals may be
  complete and the failed tree may be partial. Its modification time can
  now make it look recent. Never use it for rollback. With all writers
  stopped, check the exact failed ID from the log against both links and
  the running release. Only the operator may authorize manual cleanup of
  that specific unprotected tree. Never remove a protected release.

Before startup, exit 75 can also indicate a lock acquisition failure.
Use the operation and lock name in stderr to distinguish the stages.
See [Stale operation locks](#stale-operation-locks).

#### Ending an update early

Ctrl-C, `kill <pid>` and `systemctl --user stop <service>-update.service` end
the update only until it prints `stopping <service>`. It then exits 130
(`INT`) or 143 (`TERM`); the runner keeps running and its locks are released.
`kill <pid>` waits for the current step, such as a download, to end.

From that line on the update ignores `INT` and `TERM`, because the runner is
down, and goes to its end. Node restores the default for both signals, so
Ctrl-C can still end a Node step: during the switch the update starts the
service again and exits 70, as for any failed switch. A manual switch also
ignores both signals, but never starts the service.

If the update hangs after that line, for example because the service
manager never finishes a stop or start job, only `kill -9` ends it. A stop
of the detached unit does the same after its stop timeout, 90 seconds
unless the service manager is configured otherwise. Then check in order:

1. No child of the update is left, and `systemctl --user list-jobs` shows no
   job for the service. Both can outlive the update.
2. Both links, the releases they name, the service state and the registered
   identity. Start the service, or [roll back](#463-rollback), if needed.
3. Which locks belong to the ended update. Remove only those, as in
   [Stale operation locks](#stale-operation-locks).

Use a single-line install root and configuration directory, including when
set through environment variables. Neither may start with `-`.
Use a literal `--service` base beginning with an ASCII letter or digit.
Remaining characters may be ASCII letters, digits, `.`, `_`, `:` or `-`.
One optional final `.service` is accepted. Patterns, instances and repeated
suffixes fail with exit 64. For base `name`, the worker manages
`name.service` and the detached job is `name-update.service`. The updater
attempts to reset that job's failure state before submission. Only successful
submission produces `ENQUEUED`.

`--detach` queues the update as a transient **service** unit via
`systemd-run --user --no-block`. **Always use it when running from an agent under
the runner**; without it, stopping the runner kills the caller and later steps
never run.

**The queued unit does not inherit the caller's environment.** A transient
unit runs with the user manager's environment, not this shell's, so `--detach`
forwards only its explicit `--setenv` values: `PATH` and `KAOIRO_RUNNER_DIR`
always, plus `KAOIRO_RUNNER_CONFIG` and `KAOIRO_NODE` when set in the calling
shell. Nothing else is forwarded;
in particular `KAOIRO_RUNNER_TOKEN` never reaches the update unit. If the
worker needs a Node or a `kaoiro-runner` binary that the user manager's default
`PATH` does not resolve, export `PATH` / `KAOIRO_NODE` in the shell that runs
`--detach`. Node availability is checked before submission; a missing Node
refuses without ENQUEUED. Other worker failures remain visible in the unit's
journal below.

**The isolation is by cgroup, not process group.** The `systemd.kill(5)` default
`KillMode=control-group` kills every process in a unit's cgroup when it stops. The
transient service escapes because it gets an **independent cgroup whose parent is
the service manager**; adding `--scope` removes this property (inherits the
caller's environment and runs synchronously).

**`--detach` does not report success.** With `--no-block`, `systemd-run(1)` returns
once the start request is “only verified and enqueued”; when this command returns,
the update **may not have started**. Output contains only the enqueued unit name
and check commands; its exit status says nothing about the result. **The operator
performs final verification.**

```sh
journalctl --user -u kaoiro-runner-update.service -f
systemctl --user status kaoiro-runner-update.service
"$install_root/current/deploy/kaoiro-runner-launch.sh" --version
```

Main options:

| Option | Default | Meaning |
|---|---|---|
| `--from-repo <path>` | — | Build a tarball from the repo and install it |
| `--tarball <path>` | — | Install an existing tarball (for distribution hosts) |
| `--from-release <tag>` | — | Fetch and verify a tagged GitHub release (Linux x64/systemd) |
| `--target <os-arch>` | — | Build target, only with `--from-repo` (`darwin-arm64` or `linux-x64`) |
| `--detach` | — | Queue update as a transient systemd user service via `systemd-run --user --no-block` |
| `--service <name>` | `kaoiro-runner` | Target systemd user unit |
| `--keep <n>` | `3` | Newest valid releases to retain, counting `current` / `previous` (never pruned); at least 1 |
| `--install-dir <dir>` | Above default | Install root |
| `--allow-dirty` | — | Allow activation of `-dirty` / `unknown`; **development hosts only** |
| `--codex-native-change` | — | Allow a target whose Codex native differs from the current release; see [Codex native changes](#codex-native-changes) |

Never delete the release referenced by `current` / `previous`, regardless of
`--keep`. Every wrapper spawn starts `dist/kaoiro.mjs` from the release the runner
started from, so the active release continues to be read after startup;
deleting it breaks a later spawn.

#### Update from a published release

With the new updater on Linux x64/systemd, pass the exact published
`vYYYY.MM.DD.N` tag. This input excludes `--tarball`, `--from-repo`,
`--target`, and `--allow-dirty`. Install `curl` and `sha256sum` on the
update host. For a detached update, check the worker result as above. If
the release changes the unit template, run
[4.6.4](#464-re-render-the-unit-by-hand) first, with the template from a
repository checkout at that tag.

```sh
"$install_root/current/deploy/kaoiro-runner-update.sh" \
  --from-release "$release_tag" --detach
```

The worker downloads the archive and its SHA-256 sidecar over HTTPS. It
checks the digest before invoking the installer. The installer checks the
expected unprefixed build version before placing or reusing a tree, so a
wrong version cannot occupy the commit's release directory. SHA-256
detects a mismatch in the retrieved files. A distribution origin that
replaces both the archive and the sidecar can supply a matching pair.

For the first upgrade from a release whose updater lacks `--from-release`,
download the archive and sidecar from the approved release. Verify the
archive against the digest recorded in the release card and use the existing
`--tarball` path. The Darwin arm64 download is for
[initial install](runner-install.md#running-as-a-service-systemd--launchd).
Darwin and musl runtime are unverified for this publication path.

#### Coordinated server and wrapper updates

For [issue #965](https://github.com/sakuraiyuta/kaoiro/issues/965), server U1
and wrapper U2 form one production release. Landings may be separate, but do
not leave production at either intermediate combination. The operator performs
the existing maintenance and [high-risk release/restore procedure](high-risk-change-release.md#4-release-and-restore-the-fleet):

1. Stop all agents and explicitly stop **every runner before the server
   commit** (`systemctl --user stop kaoiro-runner`). The updater's later stop
   does not replace this step. Stop manually launched/development wrappers
   connected to that server as well.
2. Apply the paired server release through the normal server deployment
   procedure, then run the runner updater with `--detach`.
3. Before restore, verify server and runner versions/identity and the runner
   connection. Confirm that old wrappers and pending spawns are absent. All
   agents being offline is expected at this stage.
4. Use the high-risk procedure's offline list and confirmation count to bulk
   restore. **After restore**, verify each wrapper's connection and
   `wrapper_build_info`, and record every tile's restore outcome. Partial
   success is not a completed restore.

Follow the existing failure procedure if a check fails. For rollback, stop
the runner first and restore the server **and** runner to the paired previous
release. A server-only rollback can silently deliver an unlinked `work_id` and
make a later yield fail; a runner-only rollback leaves old operation schemas.
If the switch fails, inspect the recovery start result and stop any running
runner before paired recovery. Do not invent a new gate or treat an intermediate
combination as supported. Production release approval is still required.

### 4.6.3 Rollback

Confirm that `previous` names the intended intact release. For an exit 75
after start, follow [4.6.2](#462-subsequent-updates) first.

Use the fixed physical path of a verified release containing the guarded
switch. Keep stop, switch and start in one success chain; a refused switch
must leave the runner stopped:

```sh
tool_release=<physical path of that verified release>
systemctl --user stop kaoiro-runner &&
  "$tool_release/deploy/kaoiro-runner-switch.sh" --rollback \
    --install-dir "$install_root" &&
  systemctl --user start kaoiro-runner
```

The switch refuses a rollback across a Codex native change; going back across
one is the exception in [Codex native changes](#codex-native-changes). Never
retry with an older script through `previous`. The production manual keeps the
same command as a cheat-sheet entry
([rollback](production.md#5-rollback)).

### 4.6.4 Re-render the unit by hand

A runner update does not rewrite the installed systemd user unit. Use this
procedure to make the unit match a template:

- in step 5 of the migration (4.6.1);
- when a release changes `runner/deploy/kaoiro-runner.service`, for example
  `OOMPolicy=continue`
  ([issue #1571](https://github.com/sakuraiyuta/kaoiro/issues/1571)).

The reload in step 4 makes systemd load the new unit at once, and some
settings, such as `OOMPolicy`, can already apply to the running service.
`ExecStart` and the other start-time settings apply at the runner's next
start. So re-render the unit before that start: before step 6 of the
migration, or before the update, whose own start then applies it.
Automating this is
[issue #1573](https://github.com/sakuraiyuta/kaoiro/issues/1573).

**Never redirect a render into the installed unit.** If the template cannot
be read, the shell has already emptied the unit. With this procedure, a
failure before the rename in step 4 leaves the unit unchanged and reloads
nothing. After a replacement that fails, the restore reloads only when the
restored file equals the backup. When the unit already matches, nothing
changes.

It assumes, without checking, that the unit is the default `kaoiro-runner`
under the default install root, that both paths contain only `A-Z`, `a-z`,
`0-9`, `/`, `.`, `_` and `-`, and that the unit and its drop-ins are not
written to mislead the output below. The `ExecStart` check confirms the
expected launcher of such a unit. Drop-ins are not touched. Run steps 1–5
in one shell; they share variables. Do not paste the `diff` or `show`
output into shared logs: it can contain local settings.

**Before you start.**

```sh
systemctl --user show kaoiro-runner \
  -p LoadState -p NeedDaemonReload -p FragmentPath && echo "show ok"
```

Go on only if `show ok` is printed, `LoadState=loaded`,
`NeedDaemonReload=no`, and `FragmentPath` is the unit path of step 1. The
reload in step 4 loads the pending changes of every unit, not only this
one. Reload or revert other pending unit edits first.

**1. Set the paths.**

```sh
install_root="${XDG_DATA_HOME:-$HOME/.local/share}/kaoiro"
unit_dir="$HOME/.config/systemd/user"
unit="$unit_dir/kaoiro-runner.service"
template="$install_root/current/deploy/kaoiro-runner.service"
test -f "$unit" && test ! -L "$unit" && echo "unit ok"
```

Go on only if `unit ok` is printed: the unit is a regular file and not a
symlink. `template` is the template the unit should match:

- **migration:** the default above, after step 4 has switched `current`;
- **template change:** the target release's template, in a repository
  checkout at the target commit or tag:
  `template=<repo-path>/runner/deploy/kaoiro-runner.service`.

**2. Render and check.**

```sh
new=$(mktemp "$unit_dir/.kaoiro-runner.service.XXXXXXXXXX") &&
  sed "s|@@DEPLOY_DIR@@|$install_root/current/deploy|" "$template" \
    > "$new" && test -s "$new" && chmod --reference="$unit" "$new" &&
  echo "render ok: $new"
grep -c '@@' "$new"
diff -u "$unit" "$new"; echo "diff exit: $?"
```

`mktemp` creates a new file, so nothing written here can reach the unit.
The new unit keeps the mode of the installed one. If `render ok: <path>` is
not printed, stop: run `rm -f "$new"`. Read the rest only after
`render ok`:

- `grep -c` must print `0` and no error message. Stop on any error
  message, whatever the count.
- `diff exit: 0`: the unit already matches the template. Nothing changes:
  run `rm -f "$new"` and go to step 5 to read the loaded unit back.
- `diff exit: 1`: go on only if the lines shown are the change you intend.
  For the migration those are the lines that carry the deploy path:
  `ExecStart` and one comment line. For a template change it is that
  change. Any other difference is a local edit: move it into a drop-in
  first.
- Any other exit, or `Binary files … differ`: stop.

Wherever you stop, run `rm -f "$new"`. The unit has not changed.

**3. Back up the unit.**

```sh
backup_dir=$(mktemp -d "$install_root/unit-backup.XXXXXXXXXX") &&
  backup="$backup_dir/kaoiro-runner.service" &&
  cp -p "$unit" "$backup" && cmp "$unit" "$backup" &&
  echo "backup: $backup"
```

Go on only if `backup: <path>` is printed, and **write that path down
outside the shell**: step 6 needs it. The backup directory has mode 700,
because the unit can hold local settings. Backups are never removed
automatically. If nothing is printed, run `rm -f "$new"` and stop. The unit
has not changed.

**4. Replace and reload.**

```sh
mv -f "$new" "$unit" && echo "replaced" &&
  systemctl --user daemon-reload && echo "reload ok"
```

If both `replaced` and `reload ok` are printed, go to step 5. If either is
missing, compare the unit with the backup:

```sh
cmp "$unit" "$backup"; echo "cmp exit: $?"
```

- `cmp exit: 0`: the rename did not happen, and no reload ran. Run
  `rm -f "$new"` and stop. Nothing changed.
- `cmp exit: 1`: the unit was replaced. Go to step 6.
- Any other exit: the comparison failed. Do not reload; stop and report,
  naming the backup path.

**5. Read the loaded unit back.**

```sh
systemctl --user show kaoiro-runner -p LoadState -p NeedDaemonReload \
  -p FragmentPath -p ExecStart -p OOMPolicy && echo "show ok"
```

The procedure is done, and the restart or update may follow, only when
`show ok` is printed and:

- `LoadState=loaded` and `NeedDaemonReload=no`;
- `FragmentPath` is `$unit`;
- there is exactly one `ExecStart=` line, and its `path=` field is
  `<install-root>/current/deploy/kaoiro-runner-launch.sh`;
- `OOMPolicy` is the template's value.

Otherwise do not restart the runner and do not run the update. If step 4
replaced the unit, go to step 6. If step 2 found the unit already matching,
nothing was changed: stop and look for what else sets these values, such
as a drop-in.

**6. Restore.** Do not restart the runner and do not run the update. In a
new shell, first set the default unit path and the backup path that step 3
printed:

```sh
unit="$HOME/.config/systemd/user/kaoiro-runner.service"
backup='<path printed by step 3>'
```

Then:

```sh
restore=$(mktemp "${unit%/*}/.kaoiro-runner.service.XXXXXXXXXX") &&
  cp -p "$backup" "$restore" && cmp "$backup" "$restore" &&
  mv -f "$restore" "$unit" && cmp "$backup" "$unit" &&
  echo "file restored" &&
  systemctl --user daemon-reload && echo "reload ok"
systemctl --user show kaoiro-runner \
  -p LoadState -p NeedDaemonReload -p FragmentPath && echo "show ok"
```

The reload runs only after the restored file matches the backup. The
restore is done when `file restored`, `reload ok` and `show ok` are all
printed, with `LoadState=loaded`, `NeedDaemonReload=no` and `FragmentPath`
equal to `$unit`. This confirms the file and its loading, not every earlier
setting. Otherwise stop and report, naming the backup path:

- no `file restored`: the unit can still hold the new render, and no
  reload ran. Remove the exact `$restore` path if it was created;
- `file restored` but no `reload ok`: the file is back, and its loading is
  not confirmed.

To roll the unit back later, restore a backup the same way. A release
rollback (4.6.3) does not touch the unit.

## Codex native changes

The updater and the switch compare the Codex native of the current release
with the target. When the two differ, the updater refuses before it stops the
runner and the switch refuses before it changes `current`, unless the operator
passes `--codex-native-change`. No copy of the Codex home is taken and nothing
restores one. The new native migrates the home that `CODEX_HOME` in
`runner.env` names on its first start, so a native change only moves forward.

Keep a native pin change in a release of its own, so that a rollback for any
other reason does not have to cross it. Release it with the flag:

```sh
"$install_root/current/deploy/kaoiro-runner-update.sh" \
  --tarball "$archive" --codex-native-change --detach
```

The updater passes the flag to its pre-stop check, to the switch and to a
detached worker. When the started release does not reach a good state, the
rollback line it prints carries the flag too.

Going back across a native change is an exception. Use the current release's
switch, which accepts the flag, and run these in order:

1. Stop the runner.
2. Run the switch with `--rollback --codex-native-change`.
3. Start the runner.
4. Check the running version.
5. If Codex does not work on the migrated home, set up a fresh home as in
   [Fresh home after going back across a native change](codex-home.md#fresh-home-after-going-back-across-a-native-change).
   Codex conversations are lost.

```sh
tool_release=$(readlink -f "$install_root/current")
systemctl --user stop kaoiro-runner &&
  "$tool_release/deploy/kaoiro-runner-switch.sh" --rollback \
    --install-dir "$install_root" --codex-native-change &&
  systemctl --user start kaoiro-runner
"$install_root/current/deploy/kaoiro-runner-launch.sh" --version
```

Older releases kept Codex state records under `codex-state/` and snapshots in
the directories given to their updater. The tools in this repository neither
read nor write them, but an older release reads them again after a rollback to
it, and its updater
refuses to install a newer release while one of its snapshots is retained.
Leave them until going back to such a release is no longer expected; deleting
them is the operator's decision.

## Stale operation locks

Update acquires `.lock.update` before its nested `.lock.install`; standalone
dirty replacement acquires `.lock.install`, then `.lock.update`. Both acquire
`.lock.links` when needed. Acquisition never waits: a conflicting update or
replacement exits 75. Bootstrap acquires `.lock.bootstrap` before install.
`INT` and `TERM` do not leave a lock behind; `HUP`, `KILL` or a failure to
remove or report a lock during cleanup can.
A held lock is never stolen. After worker death or boot, inspect the exact
worker/unit and paths before removing only its stale locks. Confirm that no
update/install/switch you started remains alive and that the detached
`<service>-update.service` is not running. A build-directory cleanup failure
can deliberately retain `.lock.update`; inspect and preserve that directory
before clearing the lock. PID reuse or absence is not a state transition.

```sh
rmdir "$install_root/.lock.update"
rmdir "$install_root/.lock.install"
rmdir "$install_root/.lock.bootstrap"
rmdir "$install_root/.lock.links"
```

## See Also

- [Multi-host deployment architecture](../architecture/deployment.md).
- [Server update and rollback](server-update-and-rollback.md).
- [Runner artifacts](../reference/deployment/runner-artifacts.md).
- [Runner service verification](runner-service-verification.md).
- [High-risk change release](high-risk-change-release.md).
