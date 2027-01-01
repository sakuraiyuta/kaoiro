---
title: Server update and rollback
description: Updating an existing server deployment through the deploy CLI (kaoiro-server-deploy.mjs), preconditions, failure handling, and operational-success verification.
status: accepted
last_updated: 2027-01-02
related: [deployment]
---

# Server update and rollback

The normative reference for why each step is shaped this way is
[Multi-host deployment architecture](../architecture/deployment.md). Deploy
CLI config keys and transaction states are documented in full in
[Server deploy configuration](../reference/configuration/server-deploy.md);
build-identity provenance verification is in
[Transactions and identity](../reference/deployment/transactions-and-identity.md).
This page covers the server side; the interleaved runner-side steps are in
[Runner update and rollback](runner-update-and-rollback.md).

Initial deployment is in [Server install runbook](server-install.md) and
[Runner install and distribution](runner-install.md). This page is canonical
for moving an already-running deployment to a new version.

> **The server side is a CLI** (`server/deploy/kaoiro-server-deploy.mjs`,
> issue #306), driven by a transaction manifest + journal — [4.3](#43-update-procedure)/[4.4](#44-failure-handling) below
> document it. **The runner side remains a separate, still-manual (or
> checkout-direct) procedure** interleaved with the CLI calls; [4.6](runner-update-and-rollback.md#46-migrate-to-the-release-profile-and-update-thereafter-issue-219) covers the
> release-profile automation for it. Automation does not remove the [4.1](../architecture/deployment.md#build-and-restart-boundaries)
> limits by itself — they remain until their own resolving condition is met.

## 3. Connectivity checks

1. server: verify with `docker compose ps`; sign in at
   `https://<host>/?token=<token from KAOIRO_CLIENT_TOKENS>`.
2. runner: startup logs show `runner: host=<host_id> rev=<40-hex-sha> connecting
   to wss://...` without repeated disconnects (auth failure disconnects
   immediately as `unauthorized`). Check the running invocation's full startup
   record; a `-dirty` revision is not an accepted release identity.
3. Open `/index.html` in the same browser and confirm that the legacy
   dashboard's host list contains the `host_id`.
4. On a release that bundles both clients, check where `/` goes:

   ```sh
   curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' https://<host>/
   ```

   Expect `302 https://<host>/web/index.html` if `web` is selected, or
   `302 https://<host>/index.html` if `dashboard` is. If
   `KAOIRO_DEFAULT_CLIENT` is unset or empty, the
   [release's default](../reference/configuration/server.md#bundled-web-clients)
   applies. In either case, open `/web/index.html` directly and confirm that
   kaoiro-client.web loads.

Codex uses only `app-server` ([Codex backend retirement](codex-backend-switch.md));
the `exec` backend-switching and compatibility tool has been removed.

### Update-related resolved limits

**Missing artifact provenance (former #218) is resolved**: build identity
([ADR-0053](../adr/0053-build-identity.md)) exposes the full SHA through the
health endpoint and runner registration data (4.5).

**Manual-only rollback (former #220) is resolved**: `server/deploy/kaoiro-server-deploy.mjs
rollback --transaction <id> --confirm-restore` (4.4) restores the old image and its
corresponding pre-deploy archive as one unit, re-verifying the archive and the
restored volume's contents before starting the old image. It is operator-invoked,
not automatic — the CLI never rolls back on its own — but every mechanical step
(stop, forensic-archive, verify, wipe, restore, retag, start, health poll) that used
to be manual SSH commands is now one command.

A server without [room representatives](../reference/inter-agent/rooms.md#storage-and-failure)
keeps rooms and memberships but ignores the choice index. A member
leaving and returning under that server can still be the representative
on upgrade. If the older server deletes the lobby representative, the
choice can also survive because lobby membership is implicit. The dashboard
shows the unverified ID. Check the choices after upgrading and replace or
clear unwanted ones.

An older dispatcher reads a digest row stored by this version
([issue #1725](https://github.com/sakuraiyuta/kaoiro/issues/1725)) as an ordinary generic
lost notice, and it does not restore the items of that digest.

An older server that opens a delivery ledger written by this version ignores
its retired-generation mark ([issue #1748](https://github.com/sakuraiyuta/kaoiro/issues/1748)):
a delivery issued to a retired generation stays as metadata until a bind under
another generation, as before. If this version stopped between the intent and
the entry of an issue-time retirement, an older server keeps that intent and
can dispatch it, and the same generation can then reuse its sequence under
the same loss ID. The rollback above restores the pre-deploy ledger with the
old image, so it meets neither case.

**In-place build is resolved in the release profile** ([ADR-0018](../adr/0018-runner-distribution.md),
revised 2026-08-16). Releases expand to `releases/<revision>/` and the live path
is one `current` symlink, so **build and expansion never touch a running runner**.
This remains **a host installation-shape issue** rather than a code-only fix:
hosts whose `ExecStart` points directly to a repo checkout retain the limit until
they complete the 4.6 migration.

## 4. Update and rollback

### 4.2 Preconditions

Satisfy all of the following before starting.

Codex runs on `app-server` only; hosts retaining `codex.backend` must omit it or
set `"app-server"` (see [Codex backend retirement](codex-backend-switch.md)).
For code rollback preserving app-server, verify explicit app-server before
activating old code, with the same native hash and compatible state. Unknown
creation origin alone does not prevent that same-backend rollback; unknown or
mixed current routing does. A failed reset can attempt the previous ID: stop
and retain the established backend until the failure is resolved.

- Building the image needs Docker Engine 25 or later and access to GitHub
  releases during the build. See [Server installation](server-install.md).
- **Choose the entry before recording the update settings.** An unset or
  empty `KAOIRO_DEFAULT_CLIENT` opens kaoiro-client.web after updating to a
  release that defaults to `web`. To keep the legacy dashboard at `/`, set
  `KAOIRO_DEFAULT_CLIENT=dashboard` before starting the update. Leave the value
  unchanged during the update. Rollback starts
  the old image with the settings recorded at update time. An image
  that supports this setting but lacks kaoiro-client.web cannot start
  with `web`.
  Keep two private copies of `server/.env`: the original before any edits
  and the exact file in place when you start the update. If you set
  `KAOIRO_DEFAULT_CLIENT` before updating, these copies can differ.
  [Rollback](#44-failure-handling) checks the hash of the second copy.
  To change the default on the updated server, follow
  [the separate procedure](#change-the-default).
- **Pin the target to a full 40-character SHA.** Do not depend on `git pull`; record
  the SHA in the change log.
- **Advance both server and runner to the same target.** Advancing one side alone
  breaks the same-SHA postcondition and runs an unverified combination.
- **Check source cleanliness for tracked and untracked files.** `git diff --quiet`
  misses untracked files; require empty `git status --porcelain` output.
- **Ensure the server host's SSH host key is in `known_hosts`.** Do not bypass with
  `StrictHostKeyChecking=no`.
- **Ensure every persistence path resolves under the named volume.** The source of
  truth is `KaoiroServer.PersistencePaths`
  (`server/lib/kaoiro_server/persistence_paths.ex`). An unlisted store can **silently escape backup**
  (`KAOIRO_USERS_PATH` did so, losing the user ledger on container recreation;
  issue #217).
- **Know which persistence stores are new in the target image.** A store
  absent from the old manifest is eligible for `--accept-new-store <ENV_NAME>`
  only when the old image advertises the supported exhaustive and stable store
  contract. The operator must independently establish that no earlier data
  needs migration; the CLI cannot prove the absence of historical data. See
  4.3 (2) and the 4.3 (5-b) paragraph that begins
  "For a genuinely new store".
- **Confirm there is no active work** (human judgment). Stopping a runner stops all
  wrappers beneath it ([Run as a service](runner-install.md#run-as-a-service)); conversation state is not
  persisted, so in-progress exchanges are lost.
- **The deploy host's `tar` must be GNU tar.** The CLI's own archive-listing
  parser assumes GNU `tar tv*`'s output format; a bsdtar or busybox host fails
  loudly (a parse error, not a silent misread) once the archive has already
  been written.
- **A destructive rollback refuses, in its preflight, a manifest whose
  `required_entries` do not match the archive's current `LC_ALL=C` listing**,
  before any stop, archive, or wipe. In practice this is a manifest that
  recorded a non-ASCII entry name in unescaped UTF-8, as listings made before
  issue #552 under a UTF-8 locale did. Such a transaction is not restored
  automatically.
- **A host that predates the deploy CLI is a normal, safe starting point.** It
  has a live container and no transaction history. Before trusting the CLI
  with a real update, run `node server/deploy/kaoiro-server-deploy.mjs status`
  and expect `container.running: true` and `doneTransactions: []`. The running
  image must have been built with valid build arguments containing a commit
  `revision` (4.3 reads the old SHA from the image's own
  `/app/build-info.json`). Preview the first update with `--dry-run`; nothing
  else needs migrating, because the CLI works from whatever is running. Such a
  host has nothing to roll back to until it has gone through one `update`:
  rollback is possible only for a transaction the CLI itself created.
- **Use exactly one `backup_root` per deployment host.** The single-writer
  lock every mutating command (`start`/`update`/`rollback`) takes lives under
  `backup_root`, keyed by the checkout's own path — two DIFFERENT
  `backup_root` values for the SAME checkout get two INDEPENDENT locks, so a
  concurrent run against the same deployment would not be caught. Keep the
  `--config` file's `backup_root` the same across every invocation on a host
  (the default, `~/kaoiro-deploy`, already satisfies this without a config
  file at all).
- **Exclusive writer contract and container mount constraints under `backup_root`.**
  The checkout-keyed lock (`<backup_root>/.lock.<key>`, derived from
  `realpathSync(repo)`) governs mutating CLI runs only; `backup_root` and its
  transaction directories (`manifest.json`, `journal.json`, and temporary
  `.restore-stage-*`) require no concurrent external backups or manual edits.
  Direct same-UID or host `root` tampering with `.restore-stage-*`, its parent
  directory, or transaction metadata is outside the rollback staging fault
  boundary. On `root_squash` NFS or Docker `userns-remap` hosts, ensure the
  Docker daemon can read private `0700`/`0400` staged files under `backup_root`
  (destructive `rollback` preflight checks this with `alpine:3` before stop).

Before a server restart, check the dashboard's **Action needed** list.
Pending markers expire on restart and peers receive no expiry notification.

#### Child tool environments

The CLI's Git commands use the closed `git` profile; health curl and archive
tar commands use `authority`. Their `CHILD_PATH` starts with the current Node
executable's directory, followed by `/usr/local/bin:/usr/bin:/bin`; locale is C.
See the [child environment contract](../reference/security/enforcement-boundaries.md#child-process-environments) for
profile authority. Git keeps repository-local configuration and normal
HOME/session-based SSH access, while global/system Git configuration,
ambient Git overrides and HTTP tokens are excluded.

Health curl keeps normal HOME-based configuration and system CA lookup.
`KAOIRO_DEPLOY_CURL_BIN` can select an absolute executable; default tool names
must resolve on `CHILD_PATH`, including tar's gzip dependency. Ambient proxy,
`CURL_HOME` and custom-CA variables are excluded. Environments requiring those
variables will fail health polling until configured compatibly with the
existing profile. Configuration files and explicitly selected tools retain
their own authority. Docker selection and configuration remain in the
separate Docker helper.

### 4.3 Update procedure

The server side is `server/deploy/kaoiro-server-deploy.mjs` (issue #306): one
command per step, backed by a transaction manifest + journal under
`backup_root` (default `~/kaoiro-deploy/`). Run it as a normal user directly on
the server host, inside its checked-out repo — it runs every `git`/`docker`
call itself. Unlike the old manual runbook, **none of the commands below are
wrapped in `ssh '...'`**: log into the server host once for the CLI calls,
and separately into the relevant runner host for (3)/(4)/(7)
(section 2 covers multi-host runner deployment; a single-host lab setup may
have both be the same machine).

```sh
node server/deploy/kaoiro-server-deploy.mjs <command> [flags...]
```

The deploy CLI passes its shell environment to Docker and Compose, overriding
build identity `KAOIRO_BUILD_*` values with its own when building an image.
`DOCKER_HOST` and `DOCKER_CONTEXT` affect the daemon selection; Compose also
reads variables referenced by its files from that environment. Before deployment,
check the connected daemon from the same shell with this read-only command and
confirm its name is the intended one:

```sh
docker info --format '{{.Name}}'
```

Deploy CLI `--config` keys are documented in [Server deploy configuration](../reference/configuration/server-deploy.md).
The config file is optional but required for anything other than the built-in
defaults: a `0600` JSON file owned by the user that runs the CLI, passed as
`--config <path>` to every subcommand.

**`update --dry-run --target <target-sha>` performs only reads.** Run it first
on every update, not only the first time the CLI touches a host. It never
fetches from `origin` (issue #322 S1) — an EARLIER version did, which mutated
the checkout's remote-tracking refs and object store despite `--dry-run`'s
own read-only contract. It instead checks whether `target` is already a known
commit object in the LOCAL repo (`git cat-file -e`, no network at all) and
reports that under `targetKnownLocally` alongside `fetched: false` — an
explicit signal that this reflects refs as of the last real `git fetch`, not
a live query. Run a real `git fetch origin` yourself first if the answer
needs to be current.

A non-dry `update` fetches `origin` inside `runBuild` before its fast-forward
merge. The dry-run plan includes that future fetch without performing it.

### Delivery policy revision recovery

After restoring the delivery-policy store from a backup, a live wrapper may
report `delivery_policy_revision_below_high_water` with the received revision
and its retained `high_water`. It rejects that lower row without an ack and
stays fenced on a supporting rejoin. Normal root delivery remains available.

Verify the restored store and effective policy first, then restart the
affected wrappers through the normal operator stop/restore procedure. A new
wrapper process has no prior high-water and applies the restored current row
before acknowledging it. Confirm its matching current-revision ack and an
eligible on/off control. Do not edit wrapper history, reset a policy on a
timer, or treat a reconnect as recovery. For a wrapper release use the
[high-risk release procedure](high-risk-change-release.md).

### Delivery policy store placement

When the prepared target declares `delivery_policies`, `update` checks its
placement after env consistency and before checking `--maintenance-approved`.
This runs on both matched paths and explicitly accepted new-store mismatches,
and runs again when resuming an already checked transaction. A dry-run does
not create a target/probe or claim this check passed.

The target release's actual `DeliveryPolicies.resolved_path()` must equal the
effective Compose `KAOIRO_DELIVERY_POLICIES_PATH`. Its deepest containing mount
must be the writable named `/var/lib/kaoiro` volume already used for backups.
Temporary/outside paths, dot components, symlinks, unreadable components,
nested bind/tmpfs/different volumes and incomplete inspection refuse the
update before maintenance or stop. Image VOLUME declarations at or under the
state target refuse even if Compose would override them; that precedence is
not inferred from unmeasured cases. A non-shadowing sibling mount is allowed.

The check observes Compose volumes and service `tmpfs:` plus image VOLUME,
then inspects both `.Mounts` and `HostConfig.Tmpfs` in a uniquely named
one-shot target container with no network or published ports. Existing mounts
are read-only; named volumes use `volume-nocopy`. The release is evaluated
without starting the server/application or opening its state files. Only the
owned probe and its anonymous volumes are removed. Probe/cleanup failures are
refusals, and a refused prepare restores the old `latest` image tag.
Mountpoints for sibling mounts inside the state volume must already exist;
the read-only probe refuses if Docker would need to create them there.

`policy-store-placement.json` binds the transaction, target image, effective
Compose/environment digests, runtime path, full normalized mount table,
selected volume and Docker/Compose versions. Its path/hash is checkpointed
in the prepare journal before returning maintenance-required exit 64, then
referenced by the maintenance observation and final manifest. Missing or
tampered evidence refuses resume; changed bindings or mount observations
require investigation rather than reuse of a previously accepted record.
Do not edit these files to force a resume.

Targets with neither the new module nor registry entry remain compatible;
a target with only one refuses. Deploy this CLI guard before or with a
store-introducing server image. Protocol/store and admission must land
together so an exposed off policy is enforced. Old servers cannot enforce
new policy rows; rollback retains the file but does not promise fresh-agent
opt-outs on an old server.

**Separate prepare (no downtime) from commit (the stop window)** — steps
(1)/(2) below now run automatically, inside one `update` invocation, ending
right before the stop window; steps (5)/(6) run automatically inside a second
`update` invocation once `--maintenance-approved` is given. The split exists
because the human-judgment points in this deploy (an abnormal stop, a lost
ledger, an ambiguous recovery) get no `--skip` / `--force` flag by design;
requiring an explicit second invocation is that same policy applied to the
routine case, not an oversight.

**Do not count server-image build time as server downtime.** The old container
keeps running with its old image ID throughout (1)/(2).

**Do not edit `server/docker-compose.yaml` between prepare and commit/resume.**
The CLI records its sha256 at prepare and re-verifies it before the stop
window; a change since prepare refuses the commit/resume outright (`update`
exits non-zero, nothing is stopped) rather than starting against a compose
file this transaction never approved. The same check applies to `rollback`
(against the compose sha256 the ORIGINAL update recorded), before any
destructive step. If the compose change is intentional, start a fresh
transaction instead of resuming the old one.

**Whether runner build time is downtime depends on the host installation
shape** (unchanged — the runner is a separate system, outside issue #306's
scope).

- **Release profile** (migrated in 4.6): build and expansion stay under
  `releases/<revision>/`, so **downtime is only switching `current` and restarting**.
  Build time is not outage; the 4.6 update command handles the sequence.
- **Checkout-direct** (not migrated): the 4.1 in-place-build limit can capture a
  mixed artifact when building while active. Therefore **runner build time is
  runner downtime**; include it in outage estimates. Steps (3) / (4) below are
  for this shape.

In particular, **confirm runner build success before switching the server**. The
reverse order can leave an unverified “new server × old runner” combination when
the build fails.

```mermaid
flowchart TD
  A["update --target sha<br/>(1)+(2): retag old, build, persistence-path check"] -->|env_consistency mismatch| R0["CLI retags latest back to the old image itself (verified);<br/>a mismatching new store resumes with --accept-new-store"]
  A -->|ok, exits asking for --maintenance-approved| C["(3) Stop runner"]
  C --> D["(4) Advance local to target<br/>frozen install + build"]
  D -->|failure| R1["Abort cleanup 4.4-0<br/>4.4-2"]
  D -->|success| E["update --transaction id --maintenance-approved<br/>(5)+(5-c)+(6): stop, archive, up, poll"]
  E -->|clean-stop check fails| R5["4.4-1: docker start the OLD container<br/>manually — not resumable"]
  E -->|archive/up/health/stability fails| R3["4.4-1 or 4.4-3: manual recovery /<br/>rollback --transaction id"]
  E -->|success, phase=done| H["(7) Start runner"]
  H -->|failure| R4["Repair and rerun 4.5<br/>or rollback --transaction id<br/>4.4-4"]
  H -->|success| I{"Does 4.5 operational<br/>success hold?"}
  I -->|no| R6["Repair and rerun 4.5<br/>or rollback --transaction id<br/>4.4-5"]
  I -->|yes| Z["Complete"]
```

**C / D in the diagram (stop runner → build) apply to checkout-direct hosts.**
Release-profile hosts can build in parallel with A; they stop the runner only just
before switching `current` (4.6).

Substitute each environment's values for the placeholders below.

`<container>` / `<volume>` / `<target-sha>` / `<transaction-id>` /
`<backup-dir>` / `<timestamp>` / `<uid>` / `<gid>`

**(1) Save the old image (automatic, inside `update`'s prepare)**

```sh
node server/deploy/kaoiro-server-deploy.mjs update --target <target-sha>
```

Retags the image ID **actually used by the running container** — never
`latest`, which the build in (2) is about to move — as
`kaoiro-server:rollback-<old-sha>`, and verifies the tag by read-back before
continuing. Recorded in the transaction's `journal.json`
(`<backup_root>/<transaction-id>/journal.json`, `old_image_saved` phase):
old image ID, rollback tag, old SHA, compose artifact SHA. Nothing to run
manually.

**The old SHA comes from the old image's own `/app/build-info.json` (issue #322
S2), never `git rev-parse HEAD` in the local checkout or the running
container's health endpoint.** `update` reads it without networking:

```sh
docker run --rm --entrypoint cat <old-image-id> /app/build-info.json
```

It requires `revision` to be a full 40-hex SHA. A pre-build-info image, a
missing file, or a build with no revision is refused before the transaction
directory is created; rebuild the old image with build arguments before
updating rather than silently naming a rollback after an unrelated checkout.

**(2) Prepare the server image (automatic, no downtime)**

Still part of the same `update` call. `KAOIRO_BUILD_VERSION` / `KAOIRO_BUILD_BRANCH` /
`KAOIRO_BUILD_CHANNEL` / `KAOIRO_BUILD_REVISION` / `KAOIRO_BUILD_DIRTY`,
plus the frozen `KAOIRO_BUILD_IDENTITY_JSON`
(build identity, issues #218/#288, [ADR-0053](../adr/0053-build-identity.md),
[ADR-0056](../adr/0056-project-calver-build-version.md)) are computed by
`scripts/build-identity.mjs` and passed **directly into `docker compose
build`'s child process environment** — no shell `eval`, so there is no
`set -a` step to forget (the exact footgun a hand-run `eval "$(...)"; docker
compose build` used to hit when the auto-export was missing). The production builder waits for the exact landing tag/claim before building
and verifies the source before/afterward. Every image/dashboard consumer uses
the same frozen JSON. The old
container keeps running with its old image ID; failure here has zero impact
on the live system.

**Issue #220 absorption — persistence-path / env consistency.** The target
image exposes `KaoiroServer.PersistencePaths.manifest/0` (issue #310).
`update` first checks whether the image even carries that module — a plain
`ls` of its own compiled beam file inside the image, needing no config boot
at all:

```sh
docker run --rm --entrypoint /bin/sh <image_id> -c \
  'ls /app/lib/kaoiro_server-*/ebin/Elixir.KaoiroServer.PersistencePaths.beam \
    >/dev/null 2>&1 && echo present || echo absent'
```

Only when that reports `present` does `update` go on to query the manifest:

```sh
docker run --rm --entrypoint /app/bin/kaoiro_server <image_id> eval \
  'IO.puts(Jason.encode!(KaoiroServer.PersistencePaths.manifest()))'
```

**The contract #310 must satisfy**: stdout is a JSON array; each element has
exactly the keys `store` (string), `env` (the persistence-path env var name),
`default_file` (the bare filename under the fallback dir), and `default_path`
(the ABSOLUTE path `runtime.exs`'s own fallback resolves to when `env` is
unset). The beam-file probe determines module presence. The update refuses
before stopping the service if either image lacks the module, the probe
fails, the eval call fails, or either image's manifest is malformed.

Two image-side conditions make the eval-based manifest query work at all (the
beam-file presence check above needs neither — it boots no config and starts
no VM), and the `server-image` CI job runs this exact command against the
image it just built to keep both pinned. `config/runtime.exs` skips its
required-variable raises when `RELEASE_COMMAND == "eval"` — the query
deliberately passes no env, so the production guard would otherwise abort it
and every present-module image would read as actively wrong. And the runtime
image installs `libsctp1`: without it the VM prints an esock warning to
STDOUT ahead of the JSON, which this section treats as actively wrong rather
than absent, so every update would fail. Both apply to any custom image
built from this Dockerfile.

`update` compares stores by their stable IDs in the target and old manifests.
Both manifests must be available and valid; a missing, malformed or timed-out
manifest refuses the update before the stop. A target default is never used as
the old container's effective path. For an existing store, the old container's
configured path, or that store's old-image default when unset, must equal the
compose destination. The destination must be a normalized absolute child of
`/var/lib/kaoiro` on the named state volume. The check is textual: it does not
verify symlinks, nested mounts, or the physical backing of an already-open file.

When the old path variable is unset, the CLI queries the old image with its
inspected `TMPDIR`, `TEMP`, and `TMP` values. Before continuing, the operator
must establish that the running process started with the inspected environment
and did not later change those values. Docker inspect cannot establish this; if
it cannot be established, use the non-destructive rollback.

A new store absent from the old image's manifest requires the old image's
`contract/0` to report `exhaustive_stable_v1` and an explicit
`--accept-new-store <ENV_NAME>`. Older images with no such contract cannot
admit an omitted store. The flag records acceptance only: the operator must
independently establish that no data in any earlier version needs migration.
The CLI checks both the target manifest's default path in the old container
and the compose destination in the resolved existing state volume. Both must
be absent; the CLI does not create a missing volume for the check. Absence at
those locations does not prove historical data never existed. If the destination
contains an entry, identify it and decide whether to preserve or move it before
retrying; use the non-destructive rollback while investigating.

A failure leaves the transaction at `build_prepared`, restores the old image
tag, and offers the non-destructive rollback without stopping the container.
For an existing or uncertain store, do not use the flag; copying a file to the
volume cannot unblock this or a new update. If a genuinely new store is
eligible and all checks and the operator's independent investigation succeed,
resume the prepared transaction with its per-store flag:

```sh
node server/deploy/kaoiro-server-deploy.mjs update --transaction <transaction-id> \
  --target <target-sha> --accept-new-store <ENV_NAME> [--maintenance-approved]
```

For an existing or uncertain store, follow the refusal and rollback guidance
in 5-b below. Copying a file to the volume cannot unblock this or a new update.

Finish or roll back an in-progress update before changing the deploy tool.
An unfinished journal with a v1 environment observation appears under
`unfinishedTransaction.error` in `status` and blocks a new update. Preserve
the records and follow [failure handling](#44-failure-handling). Complete or
recover a pending v2 transaction with a v2-aware tool before downgrading.

`update` then exits non-zero, naming the transaction and requiring
`--maintenance-approved`:

```text
update requires --maintenance-approved before the stop window opens ...
resume with --transaction <transaction-id> --target <target-sha> --maintenance-approved
once the operator has approved the maintenance window
```

**(3) Stop the runner** -- see [Runner update and rollback](runner-update-and-rollback.md#46-migrate-to-the-release-profile-and-update-thereafter-issue-219).

**(4) Advance local to the target and build** -- see [Runner update and rollback](runner-update-and-rollback.md#46-migrate-to-the-release-profile-and-update-thereafter-issue-219).

**(5) Stop the server and determine whether it stopped cleanly (automatic)**

```sh
node server/deploy/kaoiro-server-deploy.mjs update --target <target-sha> \
  --transaction <transaction-id> --maintenance-approved
```

Re-verifies the container is still running and that `--target` still matches
what was already built, then runs `docker compose stop -t 30` and checks
`exit`/`oom` against `expected_clean_stop_exit_code` /
`expected_clean_stop_oom_killed` from `--config`. **An unset expectation, a
mismatch, or an unreadable docker field are all treated as abnormal** — never
as agreement by default. On an abnormal stop, `update` aborts immediately;
there is no automatic retry loop. Recovery is manual (4.4 (1)): `docker start
<container>` to recover the OLD container — never `docker compose up`, since
`latest` already points at the new image. **This transaction cannot resume
past this point**; once the stop failure is understood, a fresh `update`
starts a new transaction.

Because the expectation has no usable default, measure it once on this host
before relying on unattended updates: stop the server manually, read what a
normal `docker compose stop` produced, and put both values in the `--config`
file.

```sh
docker inspect <container> --format 'exit={{.State.ExitCode}} oom={{.State.OOMKilled}}'
```

**If the persistence-path check refuses an existing or uncertain store, stop**
and follow (5-b); do not proceed to the stop command above.

**(5-a) Resolve the volume (automatic)**

Re-resolved from the just-stopped container's own mount (never hard-coded),
recorded in `journal.json`'s `mount_resolved` phase. An empty result aborts
the run rather than archiving nothing.

**(5-b) Existing or uncertain persistence store: refusal and recovery**

The CLI has no forward migration path for an existing store outside the state
volume. Copying a live state file to the target volume does not unblock either
the refused transaction or a new update and can lose writes. Preserve the old
container and its data: do not recreate or remove it with `docker compose up`,
`down`, or `rm` to force progress. Do not use `--accept-new-store` for an
existing or uncertain store.

Use the non-destructive rollback command printed below the refusal, also shown
by `status`. Add `--dry-run` to preview the operation; the preview is a snapshot
and can become stale. Rollback still checks the recorded container identity and
fleet conditions; if those checks fail, stop and investigate. Inspect the actual
old store path and named-volume mount without assuming the target default.

Only when the old container already reads the same store from the verified
`/var/lib/kaoiro` named-volume mount may you correct a mistaken compose or
override declaration to that already-used path. After rollback and verification,
start a new update. Do not point compose or an override outside
`/var/lib/kaoiro` merely to pass the comparison: recreating a container can
lose a store in its writable layer. If the old store is outside the volume or
its actual source or mount is uncertain, preserve the old container and stop;
a separately designed migration is required.

For a genuinely new store, establish independently that no earlier version
held data before considering `--accept-new-store`. If the old image cannot
report its manifest, the CLI refuses before probing; use the non-destructive
rollback. The target default may differ from an earlier image's actual path.
The operator must also establish the old image's actual path and investigate
whether any earlier version used the store; if that cannot be established, do
not use the flag. A missing file at the target default alone does not prove
that the store never existed. If the old manifest answers but omits the store,
it still cannot prove an earlier version did not use it. If a probe is
`undetermined`, investigate its reason; it does not authorize an empty store.

**Setting `KAOIRO_USERS_PATH` in the operator's `.env` is optional and
reference-only** — the target compose's own `environment:` entry is what
actually gates the container, and `.env`'s own line is never compared by the persistence-path check. Do not treat it as a step to keep
in sync by hand: `.env.example` and `mix kaoiro.env` both emit this line
commented out by design, so a later wizard re-run silently drops a
manually-uncommented one — an operator relying on `.env` to remember this
setting would find it quietly gone.

For [matters](../reference/inter-agent/matters.md#storage-and-recovery),
first deployment needs separate operator approval for
`--accept-new-store KAOIRO_MATTERS_PATH` after ruling out earlier data.
All normal old-manifest, environment, destination and volume checks apply.
A binary-only downgrade to an older image can leave ignored records.
On return, a configured old variable, an existing destination or an
unverifiable one blocks new-store acceptance even with the flag. The
checks run against the running old container before stop. Preserve that
container and data. Follow (5-b) and stop for a separately approved
migration if earlier records exist, even if the file was moved.

Room creation and agent registration times each occupy one extra record
in their respective stores. Older servers retain rooms, memberships and
identities. Expect one startup warning about an unrecognised directory
record which may show agent IDs and times. Registrations and rooms created
during rollback have unknown times. Old deletes can leave stale times.
On upgrade the server ignores IDs missing from the primary records and
drops their times on the next creation or deletion in that store.
Each store writes times first on creation and last on deletion, one
record per write. If a store process stops between writes, an unused
time can remain. A VM crash or power loss may also leave a time missing.
A failed time write prevents creation. Rooms return `rooms_unavailable`
and keep memory unchanged. The directory fails the call and restarts.
A failed deletion can already have removed the primary record on disk.
This assumes unique generated IDs. Reusing a deleted ID during rollback
could inherit a stale time. An invalid index loses its times only.

First deployment of the operator question store also requires explicit
operator approval for `--accept-new-store KAOIRO_OPERATOR_QUESTIONS_PATH`
after ruling out earlier data. Read [Operator question recovery](#operator-question-recovery)
before a downgrade or a restore.

Before accepting `--accept-new-store KAOIRO_STATE_SHEETS_PATH`, verify
absence at the target default and volume destination in the running
old container. Rule out earlier data elsewhere. Verify a populated
archive and restore on disposable volumes before requesting explicit
operator approval. See
[state sheet recovery](#state-sheet-recovery).

**(5-c) Archive and verify the state volume (automatic)**

The volume archive covers DETS, `matters.json`, `operator_questions.json`
and the entire `state_sheets` directory when present. A full restore
can replace or remove matter records and reports. Never recover either
store from a leftover staging file in the archive.

Allow for up to two sheet files per matter, one for the report and one
for the panels, plus the gap files of each room. The CLI reads up to
64 MiB of verbose listing output, independent of compressed archive size.
At about 107 bytes per entry that is roughly 630,000 entries in all, or
half as many matters when each has both files.
Check the expected listing size before stopping a server with a large
history. Integrity-only traversals discard the names.

Full-traversal `tar tvzf` verification (never `| head`, whose exit status
would come from `head` and mask a corrupt archive); `required_entries`
recorded from that same listing, so the recorded set is provably what the
archive contains, never a separately-scanned guess that could disagree with
it. issue #322 M4 (must-fix): the archive is fsync'd right after
verification, before its SHA-256 is recorded as a durable fact — `tar`
inside the docker container that wrote it is a process this CLI never
opened itself, so nothing guaranteed its bytes had actually reached disk
until this explicit fsync. The same applies to the forensic and
restore-verify archives `rollback` creates (4.4 (3)), and to a new
transaction's own directory entry (fsync'd on its parent, `backup_root`,
right after `mkdir` — same reasoning as `writeFileDurably`'s own
fsync-the-directory step, applied to a directory this module did not
create THROUGH that helper). A failed fsync anywhere in this chain aborts
before the fact is recorded, the same as any other checkpoint failure in
this section. Both the archive and its SHA-256 are written to
`manifest.json`, alongside the env_consistency result, image ID,
source/target SHA, volume ID, and rollback tag — the durable transaction
record `rollback` later reads.

**(6) Start the server with the prepared image (automatic)**

`docker compose up -d --no-build` (rebuilding here could produce an image
different from the one verified in (2)); then polls `GET .../api/health` until
`build_revision` equals the target SHA and `build_dirty` is `false`, waits
`stability_window_ms` confirming the container is still `running` with an
unchanged restart count, and only then advances to `done` and best-effort
prunes old transactions (`keep_generations`/`retention_days`). Any failure
from here on cannot resume via `--transaction` — see 4.4 (3) once a manifest
exists (it does, written in (5-c) before this step runs).

**(7) Start the runner** -- see [Runner update and rollback](runner-update-and-rollback.md#46-migrate-to-the-release-profile-and-update-thereafter-issue-219).

For the `status` command's output fields, the transaction phase table, and the container-branch classification, see [Server deploy configuration](../reference/configuration/server-deploy.md#transaction-states-and-status).

#### Change the default

Do this only while no update is prepared or in progress. Run
`node server/deploy/kaoiro-server-deploy.mjs status` and check that
`unfinishedTransaction` is `null`. If you use `--config` for updates, pass the
same file here; otherwise `status` can miss a prepared update. If the value is
not `null`, finish that update or roll it back first. Preparing an update moves
the `latest` image tag. Recreating the
service then starts the new release outside its transaction, and neither
`update` nor `rollback` can continue.

To change it after preparing, roll back the prepared transaction and start again.

1. Keep the exact `server/.env` from the start of the last update for
   rollback. If you have no copy of it, make one now, before you edit the
   file.
2. In `server/.env`, set `KAOIRO_DEFAULT_CLIENT=dashboard` or
   `KAOIRO_DEFAULT_CLIENT=web`.
3. From `server/`, use the same Compose project and files as the running
   server. This restarts the server, so check the **Action needed** list
   first. Recreate the service so it reads the edited file:

   ```sh
   docker compose up -d --no-build --pull never --force-recreate kaoiro
   ```

4. After the service is healthy, check the chosen redirect and both entries
   as described in [Connectivity checks](#3-connectivity-checks).

### 4.4 Failure handling

For an open transaction with a valid journal, recovery hints in `next:` lines
name the commands for its recorded phase. The same commands are available
as `unfinishedTransaction.recovery` in `status`.

If rollback (including `--dry-run` or `--confirm-restore`) refuses a v1
journal or manifest, recover with a pinned deploy tool that supports the
saved format and use its matching artifacts and runbook. Any `next:` update
or rollback command printed by the current tool will hit the same refusal.

After a killed run nothing is printed; the next invocation is refused by the
lock and names every held server lock with its own `note:` / `next:` lines (see
(0a)), then points at `status`, which lists the same locks under `locks`. The design is
[docs/plans/issue-695-transaction-state-table.md](../plans/issue-695-transaction-state-table.md).

What each command does at each persisted phase (generated from
`server/deploy/kaoiro-deploy-recovery.mjs`; a test keeps this table equal to
it):

<!-- recovery-table:begin -->
| Phase | `update` | `rollback` |
|---|---|---|
| preflight | refuse | record-close |
| old_image_saved | resume, if journal-has-target; refuse, if journal-lacks-target | non-destructive, if container-id-recorded; non-destructive, if legacy-no-container-id |
| build_prepared | resume | non-destructive, if container-id-recorded; non-destructive, if legacy-no-container-id |
| env_consistency_checked | resume | non-destructive, if container-id-recorded; non-destructive, if legacy-no-container-id |
| maintenance_gate_passed | resume | non-destructive, if container-id-recorded; non-destructive, if legacy-no-container-id |
| stopping | refuse | non-destructive, if container-id-recorded; non-destructive, if legacy-no-container-id |
| stopped | refuse | non-destructive, if container-id-recorded; non-destructive, if legacy-no-container-id |
| mount_resolved | refuse | non-destructive, if container-id-recorded; non-destructive, if legacy-no-container-id |
| archived | refuse | non-destructive, if container-id-recorded; non-destructive, if legacy-no-container-id |
| starting | refuse | destructive |
| up | refuse | destructive |
| healthy | refuse | destructive |
| done | refuse | destructive |
| rollback_stopped | refuse | refuse |
| rollback_forensic_archived | refuse | refuse |
| rollback_restoring | refuse | refuse |
| rollback_restored | refuse | refuse |
| rolled_back | refuse | refuse |
<!-- recovery-table:end -->

`record-close` writes `rolled_back` without any Docker call. A
`non-destructive` rollback starts the container recorded at
`old_image_saved` (by id, after checking it still runs the old image) and
makes no fleet RPC, because it restores the server that ran before the
transaction. Runners or wrappers that changed identity in the meantime are
checked only by the next update's gate. Interrupted destructive rollback
phases refuse both commands; see (3a).

**(0) A prepare-phase abort left `latest` pointing at the wrong image**

Every ordinary failure between "`docker compose build` succeeds" (which
retags `latest` to the new image as its own side effect, inside 4.3 (2)) and
the transaction reaching `maintenance_gate_passed` attempts to retag `latest`
back to the old image and says in its message whether the read-back confirmed
it. Any `rollback` of the transaction does the same. Only when the message
reports a failed restore, or the run was killed, confirm manually:

```sh
docker image inspect kaoiro-server:latest --format '{{.Id}}'
docker inspect <container> --format '{{.Image}}'
```

If they differ, the old image ID is in the transaction's own `journal.json`
(`<backup_root>/<transaction-id>/journal.json`, `old_image_saved` phase,
`old_image_id`):

```sh
docker tag <old-image-id-from-journal> kaoiro-server:latest
```

**Leaving this state unattended lets the next `docker compose up` switch an
incomplete deployment into production.** The running container itself was
never touched by prepare; only `latest` needs restoring. Unlike the pre-CLI
runbook, `update` does not revert the local checkout on abort — `git merge
--ff-only <target-sha>` already ran as part of (2), and a later `update
--target <target-sha>` simply finds it already there (a no-op merge).

**(0a) `another run holds <lock-path>`**

`start`, `update`, and `rollback` all take the same single-writer lock for
one deployment (4.2's `backup_root` precondition) before reading any
state, and hold it through their own mutation — this message means another
one of the three is genuinely in flight against the same deployment right
now. Wait for it to finish (check `status`), or — only after confirming no
process actually holds it (a killed run leaves the lock directory behind) —
remove the named directory manually.

`status` lists the deploy lock under `locks` whenever the directory exists:
the lock records no owner, so `status` cannot tell a run that is still in
flight from one that was killed, and it lists the lock the same way during a
healthy `update`. The owner check above is mandatory before removing it.

Legacy release locks do not appear in status or block the ordinary deployment
lock. Legacy descriptors are ignored without warning; see
[legacy descriptor and JSON compatibility](build-identity-and-release-tags.md#deployment-completion-and-legacy-descriptors).

**(1) The commit step failed before reaching `done`** (4.3 step 5 / step 5-c)

The commit half (`update --maintenance-approved`) has no resume support: any
failure from `stopping` through `starting`/`up`/`healthy` leaves that
transaction permanently unresumable. What to do next depends on how far it
got — read the failing command's own error message, which names the phase.

- **Stop was not clean**, or **the archive failed or was refused** (empty
  volume, `tar` verification failed): the container is stopped and nothing
  past it has run. Never run `docker compose up` here, since `latest` still
  points at the new image (compose would start it). Inspect
  `docker logs --tail 50 <container>` for the actual reason, then run the
  printed non-destructive `rollback`: it restores `latest`, starts the
  original container and closes the transaction, after which a fresh
  `update` (a new transaction) can retry. **Do not use `--force-recreate`**
  here — the original container (and, for a first-application migration, the
  fallback-path ledger inside it) still exists; recreating it would destroy
  the migration source.
- **`compose up` / health / stability failed after the archive succeeded**: a
  manifest now exists for this transaction (written in 4.3 (5-c), before
  `starting`), so **(3)** below — `rollback --transaction <transaction-id>
  --confirm-restore` — is the supported recovery once you decide not to keep
  retrying forward.

**(2) Runner build failed** -- see [Runner update and rollback](runner-update-and-rollback.md#46-migrate-to-the-release-profile-and-update-thereafter-issue-219).

**(3) Roll back a committed transaction** (4.3 step 6)

Before a volume restore, stop wrappers and prevent automatic reconnection
as described in [Operator question recovery](#operator-question-recovery).

```sh
node server/deploy/kaoiro-server-deploy.mjs rollback \
  --transaction <transaction-id> --confirm-restore
```

If Compose recreated the container after the update, you can still roll back.
Before running the command, restore `server/.env` exactly as it was at the
start of the update, byte for byte, using the second copy from
[4.2](#42-preconditions). It may differ from the original before edits.
The CLI records only the file's hash. Keep both copies where only you can
read them. If the contents differ, the CLI reports a changed Compose plan
and refuses rollback before stopping any container.

Use `--dry-run` to validate the journal and see whether the recorded phase
calls for destructive recovery. The preview does not compare `server/.env`, so
it can succeed with the wrong copy. The real destructive command also validates
the manifest and recovery artifacts. A v1 environment observation in the
manifest causes a refusal before Docker mutation, even if the preview
reported a destructive operation.

`rollback` re-validates the selected journal, closes a transaction parked
at `preflight` by record alone, and refuses one already mid-rollback (see
(3a)) or fully rolled back. The recovery table above defines the decision
for each phase.

- **Non-destructive** (transaction reached anywhere from `old_image_saved`
  through `archived` — `docker compose up -d` never ran, so no state restore is
  needed): retags `latest` back to the old image (verified by read-back) and
  `docker start`s the original container — a harmless no-op if it was never
  actually stopped.
- **Destructive** (transaction reached `starting`/`up`/`healthy`/`done` — a
  new container was started at least once, so **treat state as opened**;
  there is no guarantee old code can read DETS written by new code, issue
  #209 previously changed a tuple from 3 to 4 elements): verifies the WHOLE
  recovery pair **before touching anything** (no stop, no wipe): checks old
  image existence and `docker compose config`, sweeps stale `.restore-stage-*`
  entries in the transaction directory under lock (failing closed on error),
  checks `backup_root` free space is at least the pre-deploy archive size `A`,
  opens `manifest.archive.path` once (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`,
  rejecting symlinks, FIFOs, and non-regular files via `fstat.isFile()`),
  streams it into a private `0700`/`0400` staged copy
  `<txDir>/.restore-stage-<id>/archive.tar.gz` while verifying SHA-256, runs
  host `tar tzf` and `tar tvzf` (`required_entries`) on the staged copy, and
  runs `ensureAlpineImage` plus `alpine:3` `sha256sum /backup/archive.tar.gz`
  against the read-only staged mount. Swaps/corruption read during that single
  `fd` copy refuse before stop; once committed to the staged copy, changes to
  `manifest.archive.path` do not affect subsequent steps. The live fleet
  check rejects multiple running servers unless you pass `--fleet-stopped`,
  which skips this check. In either case, rollback checks
  both Compose plans' containers and all state volume users before any
  stop. It then proceeds to recheck each candidate, stop running members,
  forensically archive the CURRENT volume state (`F`, full-traversal
  verified), re-verify
  SHA-256 (`O_NOFOLLOW | O_NONBLOCK`) and `tar tzf` on the **staged copy**
  right before the wipe, wipe `/data` (`find -mindepth 1 -maxdepth 1 -exec
  rm -rf -- {} +` — bare `rm -rf /data/*` would leave dotfiles behind) and
  restore from the read-only staged mount `/backup/archive.tar.gz`, remove
  the staging directory before creating `rollback-restore-verify.tar.gz`
  (`V`), confirm `V` matches `required_entries` **exactly** (owner and mode
  included), retag `latest`, recreate with `--force-recreate`, and poll
  health for the old SHA. Normal archive peak disk usage is `max(A + S + F,
  A + F + V)` (`S = A`); if removing the staging directory fails after `tar
  xzf`, a synchronous `stderr` warning names the residual path without
  failing the completed restore and `V` may temporarily raise peak usage to
  `A + S + F + V`.

Both paths advance the transaction to `rolled_back` on success — a rollback
of an already-`rolled_back` transaction is refused; investigate manually if it
needs to be redone. **The backup restored must correspond to the image
started**: `rollback` always restores the pair together, from the same
transaction's manifest, never “old image only” or “backup only”.

**(3a) A rollback stopped part-way** (`rollback_stopped`,
`rollback_forensic_archived`, `rollback_restoring`, `rollback_restored`)

Both `update` and `rollback` refuse these phases. Automatic resumption is
not supported; the operator can recover using the recorded transaction and
saved Compose plan. The journal is not changed. Stale `.restore-stage-*` directories under `<txDir>` are swept automatically
only when an eligible destructive `rollback` (phases prior to
`rollback_stopped`) acquires the checkout lock; once a transaction enters
`rollback_stopped` or later, neither `rollback`, `status`, nor `prune`
cleans them automatically, so inspect and manually remove any residual
`.restore-stage-*` directory during manual recovery.

Use Bash, Docker with Compose, jq, GNU tar, Python 3 and the existing deploy CLI on the deployment host. Independently confirm that no deployment, rollback, backup, host-side writer, or other operator is active, and that the affected fleet is stopped or independently verified compatible with the old image. Docker's volume filter cannot find host-side writers or containers bind-mounting Docker's internal volume directory. If a lock exists, stop and follow 4.4 (0a), including its owner check. Never edit a journal.

Set and export an absolute `REPO` (the checkout). Extract the marked block
into a private file outside the repository, replacing the output path below.
Verify the saved file's contents and its SHA-256 against the expected value
before running it.

```sh
sed -n '/^<!-- manual-recovery:begin -->$/,/^<!-- manual-recovery:end -->$/p' "$REPO/docs/operations/server-update-and-rollback.md" | sed '1,2d;$d' | sed '$d' > /absolute/path/to/recovery.sh
```

Expected SHA-256: `aa6c4cee757b77f9f8d2d15b3270cc6b21fbfd14ccbf802fc595f5341f65ecc1`

Set and export absolute `ROOT` (backup root), `TX` (transaction ID),
`HEALTH` (reachable health URL), and `CONFIG` (deploy config), if used.
Run the saved file as a child using `bash -eu /absolute/path/to/recovery.sh`;
do not paste it into an interactive shell. It asks for fresh human confirmation
before wipe, before restoring the old image tag, and before quarantine. Do not
log the Compose config or .env. Stop on any nonzero exit or unexpected result.
The block is an operator procedure, not an automatic gate.

The saved plan is checked against file, environment, and normalized Compose hashes. `jq -S` can conservatively reject equivalent JSON serialized differently: investigate, never bypass. For the first three phases preserve the forensic archive, check the pre-deploy archive and required entries, restore, and compare a new archive of the restored volume including content hashes. For `rollback_restored` never wipe: a matching old-image container may already have written to the restored volume. Quarantine is a deliberate operator decision; it neither completes the journal nor preserves a rollback-tag claim.

The manual process does not update the journal: after a partial or completed wipe, the original phase still appears even though it no longer describes the live volume. On any failure, stop; inspect actual container, volume, evidence files, tag, health and lock before deciding what happened. If forensic or verification evidence already exists, do not restart this block or overwrite it. After a wipe or possible start, never repeat the wipe based on the journal phase. If health fails after tagging or startup, investigate from tag/container/health state and preserve all evidence; do not rerun restoration. An unchanged preflight failure before any evidence or mutation can be retried only after correcting the verified cause and repeating all independent checks.

<!-- manual-recovery:begin -->
```bash
set -euo pipefail
for tool in docker jq tar python3 sha256sum git node curl realpath stat; do command -v "$tool" >/dev/null; done
: "${ROOT:?set ROOT}" "${TX:?set TX}" "${REPO:?set REPO}" "${HEALTH:?set HEALTH}"
CONFIG_ARGS=()
if [ -n "${CONFIG:-}" ]; then CONFIG_ARGS=(--config "$CONFIG"); fi
SERVER=$REPO/server; DIR=$ROOT/$TX; J=$DIR/journal.json; M=$DIR/manifest.json
[[ "$TX" =~ ^[0-9]{8}T[0-9]{6}Z$ ]]
test ! -L "$DIR"
test "$(realpath "$DIR")" = "$(realpath "$ROOT")/$TX"
jq -e --arg tx "$TX" --slurpfile j "$J" '.transaction_id == $tx and $j[0].transaction_id == $tx and ($j[0].history | map(select(.phase=="old_image_saved")) | length == 1)' "$M" >/dev/null
node "$REPO/server/deploy/kaoiro-server-deploy.mjs" status --repo "$REPO" "${CONFIG_ARGS[@]}" | jq -e --arg tx "$TX" '.locks == [] and .unfinishedTransaction.id == $tx' >/dev/null
PHASE=$(jq -er '.phase' "$J")
case "$PHASE" in rollback_stopped|rollback_forensic_archived|rollback_restoring|rollback_restored) ;; *) exit 1;; esac
OLD=$(jq -er '.history[] | select(.phase=="old_image_saved") | .observation.old_image_id' "$J")
SRC=$(jq -er '.history[] | select(.phase=="old_image_saved") | .observation.old_sha' "$J")
VOL=$(jq -er '.volume_id' "$M"); PROJECT=$(jq -er '.recovery_plan.identity.project_name' "$M")
ARCHIVE=$(jq -er '.archive.path' "$M")
test "$SRC" = "$(jq -er '.source_sha' "$M")"
test "$ARCHIVE" = "$DIR/archive.tar.gz"
test "$(docker image inspect "$OLD" --format '{{.Id}}')" = "$OLD"
test "$(sha256sum "$ARCHIVE" | cut -d' ' -f1)" = "$(jq -er '.archive.sha256' "$M")"
LC_ALL=C tar tzf "$ARCHIVE" >/dev/null
jq -e '.recovery_plan.compose_files | length >= 1 and length <= 2' "$M" >/dev/null
FIRST=$(jq -er '.recovery_plan.compose_files[0].path' "$M")
test "$FIRST" = "$DIR/recovery-compose.yaml"
test "$(sha256sum "$FIRST" | cut -d' ' -f1)" = "$(jq -er '.recovery_plan.compose_files[0].sha256' "$M")"
test "$(git -C "$REPO" show "$SRC:server/docker-compose.yaml" | sha256sum | cut -d' ' -f1)" = "$(sha256sum "$FIRST" | cut -d' ' -f1)"
set -- -f "$FIRST"
if jq -e '.recovery_plan.compose_files | length == 2' "$M" >/dev/null; then
  SECOND=$(jq -er '.recovery_plan.compose_files[1].path' "$M")
  case "$SECOND" in "$DIR/compose-override.yaml"|"$DIR/compose-override.yml") ;; *) exit 1;; esac
  test "$(sha256sum "$SECOND" | cut -d' ' -f1)" = "$(jq -er '.recovery_plan.compose_files[1].sha256' "$M")"
  set -- "$@" -f "$SECOND"
fi
if [ -f "$SERVER/.env" ]; then ENVHASH=$(sha256sum "$SERVER/.env" | cut -d' ' -f1); else ENVHASH=$(printf '' | sha256sum | cut -d' ' -f1); fi
test "$ENVHASH" = "$(jq -er '.recovery_plan.env_sha256' "$M")"
test "$(docker compose "$@" --project-directory "$SERVER" config --format json | jq -Sc . | tr -d '\n' | sha256sum | cut -d' ' -f1)" = "$(jq -er '.recovery_plan.compose_sha256' "$M")"
IDS=$(docker ps -aq --no-trunc --filter "volume=$VOL")
for ID in $IDS; do
  [[ "$ID" =~ ^[0-9a-f]{64}$ ]]
  docker inspect "$ID" | jq -e --arg project "$PROJECT" --arg phase "$PHASE" --arg old "$OLD" 'length == 1 and .[0].Config.Labels["com.docker.compose.project"] == $project and .[0].Config.Labels["com.docker.compose.service"] == "kaoiro" and (if $phase == "rollback_restored" then ((.[0].State.Running == false and .[0].State.Status == "exited") or (.[0].State.Running == true and .[0].Image == $old)) else (.[0].State.Running == false and .[0].State.Status == "exited") end)' >/dev/null
done

if [ "$PHASE" = rollback_stopped ]; then
  FORENSIC=$DIR/rollback-forensic-manual.tar.gz
  test ! -e "$FORENSIC"
  test ! -L "$FORENSIC"
  docker run --rm -v "$VOL:/data:ro" -v "$DIR:/backup" alpine:3 tar czf /backup/rollback-forensic-manual.tar.gz -C /data .
  LC_ALL=C tar tzf "$FORENSIC" >/dev/null
  python3 - "$FORENSIC" <<'PY'
import os,sys
fd=os.open(sys.argv[1],os.O_RDONLY)
try: os.fsync(fd)
finally: os.close(fd)
PY
  sha256sum "$FORENSIC"
  FORENSIC_HASH=$(sha256sum "$FORENSIC" | cut -d' ' -f1)
elif [ "$PHASE" != rollback_restored ]; then
  FORENSIC=$(jq -er '.history[] | select(.phase=="rollback_forensic_archived") | .observation.archive.path' "$J")
  test "$FORENSIC" = "$DIR/rollback-forensic.tar.gz"
  test "$(sha256sum "$FORENSIC" | cut -d' ' -f1)" = "$(jq -er '.history[] | select(.phase=="rollback_forensic_archived") | .observation.archive.sha256' "$J")"
  LC_ALL=C tar tzf "$FORENSIC" >/dev/null
  FORENSIC_HASH=$(sha256sum "$FORENSIC" | cut -d' ' -f1)
fi

check_archives() {
python3 - "$M" "$ARCHIVE" "$1" <<'PY'
import hashlib, json, sys, tarfile

def c_bytes(s):
    data = s.encode('utf-8', 'surrogateescape'); out = bytearray(); i = 0
    escapes = {ord('a'): 7, ord('b'): 8, ord('f'): 12, ord('n'): 10,
               ord('r'): 13, ord('t'): 9, ord('v'): 11, ord('\\'): 92}
    while i < len(data):
        if data[i] != 92:
            out.append(data[i]); i += 1; continue
        i += 1
        if i >= len(data): raise ValueError('incomplete tar name escape')
        if i + 2 < len(data) and all(48 <= c <= 55 for c in data[i:i+3]):
            out.append(int(data[i:i+3], 8)); i += 3
        elif data[i] in escapes:
            out.append(escapes[data[i]]); i += 1
        else:
            raise ValueError('unknown tar name escape')
    return bytes(out)

def read_archive(path):
    records = []
    with tarfile.open(path, 'r:*', encoding='utf-8', errors='surrogateescape') as tar:
        for m in tar:
            name = m.name.removeprefix('./').removesuffix('/')
            if name in ('', '.'): continue
            if m.isfile():
                h = hashlib.sha256(); stream = tar.extractfile(m)
                if stream is None: raise ValueError('unreadable regular file')
                for chunk in iter(lambda: stream.read(1048576), b''): h.update(chunk)
                kind, payload = 'file', h.hexdigest()
            elif m.isdir(): kind, payload = 'dir', ''
            elif m.issym(): kind, payload = 'symlink', m.linkname
            elif m.islnk(): kind, payload = 'hardlink', m.linkname
            else: raise ValueError('unsupported archive entry type')
            records.append((name.encode('utf-8', 'surrogateescape'), f'{m.uid}:{m.gid}',
                            f'{m.mode & 0o7777:04o}', kind, payload))
    return sorted(records)

with open(sys.argv[1], encoding='utf-8') as f: manifest = json.load(f)
expected = sorted((c_bytes(e['path']), e['owner'], e['mode']) for e in manifest['required_entries'])
original = read_archive(sys.argv[2])
if sorted(row[:3] for row in original) != expected: raise SystemExit('archive differs from required_entries')
if sys.argv[3]:
    restored = read_archive(sys.argv[3])
    if restored != original: raise SystemExit('restored archive differs from original')
print('archive entries and content comparison passed' if sys.argv[3] else 'archive entries match manifest')
PY
}

if [ "$PHASE" != rollback_restored ]; then
check_archives ''
test "$(sha256sum "$ARCHIVE" | cut -d' ' -f1)" = "$(jq -er '.archive.sha256' "$M")"
node "$REPO/server/deploy/kaoiro-server-deploy.mjs" status --repo "$REPO" "${CONFIG_ARGS[@]}" | jq -e --arg tx "$TX" '.locks == [] and .unfinishedTransaction.id == $tx' >/dev/null
IDS=$(docker ps -aq --no-trunc --filter "volume=$VOL")
for ID in $IDS; do
  [[ "$ID" =~ ^[0-9a-f]{64}$ ]]
  docker inspect "$ID" | jq -e --arg project "$PROJECT" --arg phase "$PHASE" --arg old "$OLD" 'length == 1 and .[0].Config.Labels["com.docker.compose.project"] == $project and .[0].Config.Labels["com.docker.compose.service"] == "kaoiro" and (if $phase == "rollback_restored" then ((.[0].State.Running == false and .[0].State.Status == "exited") or (.[0].State.Running == true and .[0].Image == $old)) else (.[0].State.Running == false and .[0].State.Status == "exited") end)' >/dev/null
done
read -r -p 'Confirm fleet, direct writers and concurrent operations are stopped; type YES: ' ANSWER
test "$ANSWER" = YES
VERIFY=$DIR/manual-restore-verify.tar.gz
test ! -e "$VERIFY"
test ! -L "$VERIFY"
docker run --rm -v "$VOL:/data" -v "$DIR:/backup:ro" alpine:3 sh -c 'find /data -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + && tar xzf /backup/archive.tar.gz -C /data'
docker run --rm -v "$VOL:/data:ro" -v "$DIR:/backup" alpine:3 tar czf /backup/manual-restore-verify.tar.gz -C /data .
LC_ALL=C tar tzf "$VERIFY" >/dev/null
check_archives "$VERIFY"
python3 - "$VERIFY" <<'PY'
import os,sys
fd=os.open(sys.argv[1],os.O_RDONLY)
try: os.fsync(fd)
finally: os.close(fd)
PY
fi

read -r -p 'Confirm fleet compatibility and no concurrent operations before old image startup; type YES: ' ANSWER
test "$ANSWER" = YES
docker tag "$OLD" kaoiro-server:latest
test "$(docker image inspect kaoiro-server:latest --format '{{.Id}}')" = "$OLD"
ID=$(docker compose "$@" --project-directory "$SERVER" ps -q kaoiro)
if [ -z "$ID" ]; then
  docker compose "$@" --project-directory "$SERVER" up -d --no-build --force-recreate
fi
for i in $(seq 1 80); do
  if curl -fsS "$HEALTH" 2>/dev/null | jq -e --arg src "$SRC" '.build_revision == $src and .build_dirty == false' >/dev/null; then break; fi
  sleep 1
done
curl -fsS "$HEALTH" | jq -e --arg src "$SRC" '.build_revision == $src and .build_dirty == false' >/dev/null
ID=$(docker compose "$@" --project-directory "$SERVER" ps -q kaoiro)
test -n "$ID"
test "$(docker inspect "$ID" --format '{{.Image}}')" = "$OLD"
test "$(docker inspect "$ID" --format '{{.State.Status}}')" = running

read -r -p 'Confirm fleet and no concurrent operations before quarantine; type YES: ' ANSWER
test "$ANSWER" = YES
node "$REPO/server/deploy/kaoiro-server-deploy.mjs" status --repo "$REPO" "${CONFIG_ARGS[@]}" | jq -e --arg tx "$TX" --arg src "$SRC" '.locks == [] and .unfinishedTransaction.id == $tx and .container.running == true and .health.build_revision == $src and .health.build_dirty == false' >/dev/null
test "$(docker image inspect kaoiro-server:latest --format '{{.Id}}')" = "$OLD"
test "$(docker inspect "$ID" --format '{{.Image}}')" = "$OLD"
if [ ! -e "$ROOT/.quarantine" ]; then mkdir -m 700 "$ROOT/.quarantine"; fi
test -d "$ROOT/.quarantine"
test ! -L "$ROOT/.quarantine"
test "$(stat -c %a "$ROOT/.quarantine")" = 700
test "$(stat -c %d "$ROOT")" = "$(stat -c %d "$ROOT/.quarantine")"
test ! -e "$ROOT/.quarantine/$TX"
test ! -L "$ROOT/.quarantine/$TX"
mv -T "$DIR" "$ROOT/.quarantine/$TX"
if [ "$PHASE" != rollback_restored ]; then
  test "$(sha256sum "$ROOT/.quarantine/$TX/$(basename "$FORENSIC")" | cut -d' ' -f1)" = "$FORENSIC_HASH"
fi
node "$REPO/server/deploy/kaoiro-server-deploy.mjs" status --repo "$REPO" "${CONFIG_ARGS[@]}" | jq -e --arg src "$SRC" '.locks == [] and .unfinishedTransaction == null and .container.running == true and .health.build_revision == $src and .health.build_dirty == false' >/dev/null
test "$(docker inspect "$ID" --format '{{.State.Status}}')" = running
```
<!-- manual-recovery:end -->

**(4) Runner does not restart** (4.3 step 7)

Check `systemctl --user status kaoiro-runner` and the journal. Exit code 78
(`EX_CONFIG`) is a configuration error and restart will not fix it
([Restart policy and exit codes](../reference/deployment/runner-artifacts.md#restart-policy-and-exit-codes)). Missing `dist` also produces this code, so
first check the recovery procedure in (2).

**At this point the new server has already opened state.** Do not stop at
investigation; choose one of the following.

- **Repairable on target**: repair, start the runner, and **rerun 4.5**.
- **Not repairable, or rollback chosen**: stop the runner and run **(3)**.

**(5) Operational checks are incomplete**

When any 4.5 operational-success check is missing, **do not consider the update
successful.**

**“Abort” does not mean leaving the new server running.** Keeping a
configuration that fails success criteria in production is not an abort. Use
the same two exits as (4).

- **Repairable**: repair and **rerun 4.5**.
- **Not repairable, or rollback chosen**: stop the runner and run **(3)**.

Even if the decision takes time, **retain the backup**: retention only prunes
DONE transactions past `keep_generations`/`retention_days`, never the one
`--transaction` currently points at.

#### State sheet recovery

The sheet owner uses format 1 JSON files in a private directory. Each
matter has one `m-<uuid>.json`. Each room has one `g-<base64url>.json`
for the current gap, keyed by the room ID without padding. Each can
have a second file with the same name prefixed by `p-` for read-only
panels. A panel file stores the catalog ID and compact content per author.
Include both kinds when sizing listings and backups. A missing file
reads as empty. A new gap ignores valid rows from the previous gap.
Matter history and its files can grow without bound. Power loss and missing
files can lose reports. There is no erasure control. On disclosure, stop
access, restrict the files and include backups in the incident response.

If a sheet is unavailable, check the matter store first. Inspect the
directory mode (0700), regular files (0600), space and mount. Never promote
a staging sibling. After an uncertain rename, inspect the affected file
before restarting. Do not retry the write automatically. A blocked store
may delay all sheets. Search the server logs for `state_sheets check_expired`
for final checks that exhausted the shared 500 ms budget.

Search for `state_sheets load failed` (once per file per owner lifetime).
Reads retry the file even when another failure would produce no new log.
For panels, search for `state_sheets panel load failed` (including an
unknown catalog) or `state_sheets panel rename unconfirmed`. These
failures disable only panels at that path. Check the file before restart.

Search for `state_sheets owner started` at info level. Repeated starts
without a server restart indicate owner restarts. Four deaths within
five seconds stop the sheet branch after the initial start and three
restarts. There may be no shutdown log. Check whether sheets remain
unavailable while matters still respond.
Check the cause and **Action needed** before requesting approval to restart
the server. After recovery, rejoin and verify the saved rows. Older servers
without state sheets ignore the directory. Restore it and matters together
from the same backup.
If different backups were mixed, reconcile the targets against matter
history before resuming writes. No automatic repair runs.

##### Rolling back after an assignment panel was saved

| Downgrade to a v1 server | Result |
|---|---|
| `rollback --confirm-restore` in 4.4 (3) | Restores the old image and its pre-update backup together. The live volume loses all panel and report changes since that backup. Skip steps 1–4 below. |
| Keep the current volume and change only the server version | Files containing v2 panels stay unchanged but unavailable. Follow steps 1–4 below. |

Before a binary rollback, check which catalogs the destination can read.
A server that supports only v1 panels can start with
[v2 assignments](../reference/protocol/panels-v2.md) on disk. It still
reads and updates reports, which have separate files. Report-only builds
ignore panel files. Shipping a v2 reader one release before enabling
writes would keep panels readable one release back. The release that added
v2 added its reader and writer together, so the release before it cannot
read these panels.

If you keep the current volume, stop the server before making a private
copy of the state sheet directory. Run this in the copy. It prints one
line per panel file without showing its contents. A `v2` label means at
least one row uses v2. Stop if you see `STOP` or if you expected saved
panels but see no lines. Check the directory and that `jq` is available.

```sh
for file in ./p-m-*.json ./p-g-*.json; do
  [ -f "$file" ] || continue
  label=$(jq -ers '
    "https://github.com/sakuraiyuta/kaoiro/catalogs/panels/" as $base
    | if length != 1 or (.[0].rows | type) != "array" then error
      elif any(.[0].rows[]; .catalog_id == $base + "v2") then "v2"
      elif all(.[0].rows[]; .catalog_id == $base + "v1") then "v1 only"
      else error end
  ' "$file" 2>/dev/null) || label='STOP: cannot classify'
  printf '%s %s\n' "$label" "$file"
done
```

1. Keep all panel files and the backup. For each affected `p-m-` or
   `p-g-` file, record its target and checksum before switching versions.
   Never delete, edit or convert the file to make a v1 reader accept it.
2. On the v1 server, expect `panels: "unavailable"` in sheet snapshots and
   `panel_unavailable: true` on author reads that request the panel. A single
   v2 row blocks the entire file, including v1 rows and all panel writes
   there. A room reuses its gap file. Even a previous gap can block the
   current one because validation precedes the target check. Check that
   reports still work and that the affected panel files stay unchanged.
3. With operator approval, return to a server that reads both catalogs
   using the same stores. Before resuming panel writes, compare checksums,
   rejoin and read each affected sheet. For the same target, verify both
   kinds of rows, revisions, stage times and their sources. A new gap
   should be empty. Check that report updates made during rollback remain.
4. If a checksum changes unexpectedly, reports fail or rows do not
   recover, stop and preserve the files for investigation. A full restore
   needs separate approval and can lose newer reports. Follow the joint
   recovery procedure above.

#### Operator question recovery

A binary-only downgrade to an image without this store leaves the file
unread. Preserve it. When returning to a supporting image, repeat the
store checks in 4.3 (5-b). An existing destination, an old configured
path or an uncertain history requires investigation and a separately
approved migration. The new-store flag cannot authorize overwriting data.

Format 2 has at least one of these four. Format 1 has none.

- A question with [exchanges](../reference/inter-agent/operator-questions.md#exchanges)
- A question with the key [`matter`](../reference/inter-agent/operator-questions.md#matter),
  also with `null`
- A question that asks for an [order](../reference/inter-agent/operator-questions.md#an-order-as-the-answer)
- More than 50 finished questions

A single question asked while a matter is open is enough. The file rarely
returns to format 1 by itself. Finished questions stay, newest first, up to
200 and up to the byte limit, which always leaves room for 50. Once more
than 50 stay, that alone keeps format 2. Check the format on a private
backup copy before choosing the image.

| Downgrade with format 2 | Result |
|---|---|
| Restore the backup volume | Later questions, exchanges and answers vanish. An input kept in the backup may have arrived since then and can arrive again. |
| Keep the volume and use a server with only format 1 support | Format 2 disables questions alone. The file stays unchanged. Do not edit or remove it. Return to a supporting image to resume and close questions from agents revoked meanwhile. |

In format 2, check each exchange against this table. Only the last
entry may lack a reply. An earlier delivery for the same question
does not prove that a later one arrived.

| Exchange | Allowed `delivery` |
|---|---|
| Replied, in any row | `handed_over`, `accepted`, `not_needed` |
| Unanswered, open row | `kept`, `handed_over`, `accepted` |
| Unanswered, answered or withdrawn row | `handed_over`, `accepted`, `not_needed` |
| Unanswered, closed row | `handed_over`, `accepted`, `impossible` |

A volume restore replaces the whole history. Restoring a backup from
before first use removes all later questions. Follow these steps to
avoid a second handover.

1. Stop wrappers before restoring and keep them disconnected throughout
   recovery. Disable automatic restarts that would reconnect them.
2. Complete the approved restore and volume verification. The rollback
   command can start the server. Stop it again before inspecting or
   changing the private [question file](../reference/configuration/server.md#persistent-state).
3. Preserve a private copy. In either format compare every `kept` input
   with the agent's conversation and other available records by
   **question ID, kind and revision**. Use the row revision for an
   answer and the one-based exchange number for a counter-question.
   Resolve any uncertainty with the operator before reconnecting.
   For each input already delivered, set its `delivery` to `handed_over`
   and its `delivery_at` to a UTC timestamp with six fractional digits
   and a trailing `Z`.
   - For an answer, set the row's `final_at` to that same timestamp
     and move the row to the end. Keep the
     [finished rows within their limits](../reference/inter-agent/operator-questions.md#rows).
     Never remove an open question or a kept answer to meet them.
   - For a counter-question, change only that exchange. Leave the
     question open in place and leave the row's delivery fields alone.
   - Then set `format` from the four forms above: 2 if at least one is
     there, otherwise 1. A corrected answer can add the 51st finished
     question. For an image with only format 1 support, keep at most 50.

   Always preserve the file owner and mode 0600. Before starting the server,
   recount both kinds of `kept` inputs and match them to those still due.

4. Start the server and check the row count in the
   `operator questions: ready rows=` log before reconnecting wrappers.
   On `unavailable at start`, stop the server and check the reason below.
   Only for `invalid`, restore the private copy and repeat step 3.
   For `file` or `denylist`, keep the corrected file, fix the cause and
   repeat step 4. Reverting the corrections can deliver an input twice.
   If the restored image ignores this store, check it before deploying a
   supporting version again. No automatic check prevents a second handover.

If the log says `operator questions: unavailable at start`, use the
`reason` to choose the first check. For `file`, check the mount, file type
and permissions. For `invalid`, check the JSON format and row contents.
For `denylist`, restore access to the token revocation store and restart
the server. This reason alone gives no grounds to edit the question file.

If a read fails or replacement is uncertain, questions alone become
unavailable. A save during startup cleanup can also produce
`operator questions: rename unconfirmed` instead of the ready message.
Stop the server and inspect the configured file and mount.
A missing file starts empty. Preserve the evidence and resolve the cause
before restarting. Never promote a leftover staging file.

#### Restores while an older server runs

A server without [issue #2045](https://github.com/sakuraiyuta/kaoiro/issues/2045) ignores the
saved Grok launch network. After a report, a Grok agent launched with
`danger-full-access` and network off is restored with network in its ceiling.
Do not use Restore All for such agents until the newer server is back; the
saved value survives the rollback. An Antigravity agent whose permissions are
confirmed but whose model is not is restored without its launch model.

### 4.5 Verification and its limits

Verification has two layers. **Declare success only when every operational-success
check is present.**

#### Operational success (the success criteria)

| Item | Verification |
|---|---|
| Server source is exact target | `git rev-parse HEAD`, run on the server host, equals target SHA |
| Runner source is exact target | `git rev-parse HEAD`, run on the runner host, equals the same |
| Build succeeded | Every command in 4.3 steps (2) / (4) exits 0 |
| Container is stable | No restart after a reasonable interval (about 60 seconds); `docker ps` shows `Up` |
| **Connectivity checks in section 3 pass** | **Rerun them mandatorily** — dashboard opens, runner journal shows a sustained connection, and the target `host_id` appears in the host list |

**Do not skip section 3.** `docker ps`, `git log`, and the contents of `dist` do
not verify that the server handles requests without a restart loop, that the runner
authenticates and registers, or that dashboard host projection works.

#### Agents that did not come back

A runner or wrapper built before the fix for
[issue #1877](https://github.com/sakuraiyuta/kaoiro/issues/1877) never
reconnects if the stopping server closed its socket with code 1000. The server
stop that deploys the fix still meets the old builds.

- **Reduce the chance.** The server sends 1000 to connections whose channel is
  busy, mostly while agents replay their history after a restart. Do not stop
  the server again until the agents from the previous start are back and quiet.
- **Check.** After the start, look for agents shown as `disconnected` whose
  wrapper process is still running, and for a missing `runner: registered`
  line in the runner journal.
- **Recover a wrapper.** Updating the runner relaunches every wrapper and
  clears the state. Without an update, Restore in the dashboard; when that is
  refused with `already_running`, Terminate, wait about 10 seconds and Restore
  again ([held process](../reference/protocol/runner-control.md#recovering-an-offline-agent-whose-process-is-still-held)).
  If the process is still there after that, kill it on the host (SIGKILL) and
  Restore: the runner does not relaunch a wrapper it was asked to stop.
- **Recover a runner.** Restart its service unit.
- **Reload the dashboard.** A page opened before the fix for
  [issue #1879](https://github.com/sakuraiyuta/kaoiro/issues/1879) can stay
  `disconnected` in the same way until it is reloaded.

### 4.6 Status line store recovery

The agent status line store ([status line](../reference/inter-agent/status-line.md))
latches itself after a failed write or sync: `set_status_line`,
`read_status_line` and the change log answer `status_line_unavailable`, while
the dashboard cards and `list_agents` keep the last committed lines. The store
does not recover on its own. A restart of its supervisor child, after the cause
is fixed, runs the start-up again from the file.

1. Fix the cause when there is one (free disk space, correct the permissions of
   the persistence directory).
2. Restart only the child, from the server host:

   ```sh
   docker compose -f /path/to/deployment/docker-compose.yaml exec -T kaoiro \
     /app/bin/kaoiro_server rpc '
   Supervisor.terminate_child(KaoiroServer.Supervisor, KaoiroServer.AgentStatusLines)
   Supervisor.restart_child(KaoiroServer.Supervisor, KaoiroServer.AgentStatusLines)'
   ```

   Between the two calls, readers of the store get "unavailable" for the
   duration of the restart. The supervisor stays alive whatever the result.
3. Read the result and the start-up log line (agents, entries, file size,
   retention, invalid records dropped, `dirty`).

| `restart_child` result | Meaning | What to do |
|---|---|---|
| `{:ok, pid}` | Recovered. `dirty=false` in the log line. | Nothing more. |
| `{:error, :status_line_table_already_open}` | The DETS service has not yet processed the previous process's exit; its cleanup is asynchronous. A refusal that persists means a foreign process holds the table. | Wait a few seconds and run `restart_child` again. If it keeps refusing, restart the whole server. Do not close the table from the console. |
| `{:error, {:status_line_open_failed, reason}}` or `{:status_line_move_aside_failed, _}` | The file could not be opened, or a file that is not a DETS file could not be moved aside. The file is untouched. | Read `reason`: a disk or permission error is fixed and the restart retried. A `type_mismatch` means the file at the path is not this store's; do not delete it, find out why. |
| any other `{:error, reason}` | Not necessarily the original disk or permission fault: start-up also fails on a defect in the store or an unreadable token denylist. | Read `reason` and the start-up log. Persistent I/O trouble is fixed at its source; an unexpected failure is reported, not retried or "fixed" by changing permissions over and over. A restart of the whole server also recovers. |

If the log line reports `dirty=true`, the start-up sync failed and the store
is serving the rows it read; fix the disk and restart the child again.

A file that is not a DETS file is moved to `<path>.corrupt-<UTC>-<n>` and a
fresh store starts empty (the stored retention pick is lost). Keep the backup
until the cause is understood.

**File size.** DETS files are limited to 2 GiB. Each agent keeps at most 100
entries of at most 16 KiB (about 1.6 MiB per agent); the store does not cap
the number of agents, and the total is not measured. Pruning frees space inside the file, which is reused;
the file is not compacted. The start-up log line reports the size, and `ls -l`
on `KAOIRO_AGENT_STATUS_LINES_PATH` shows it between starts.

### 4.7 Peers with an explicit allowed_tools list

For [operator questions](../reference/inter-agent/operator-questions.md),
start or restore the agent on a supporting wrapper and server. To allow these
tools automatically for a Claude Code peer with an explicit list, include `mcp__kaoiro__leave_question`,
`mcp__kaoiro__withdraw_question` and `mcp__kaoiro__my_questions`.

The status line tools are in the Claude wrapper's default auto-allow set, and
a peer whose config sets `allowed_tools` does not use that set. After updating
to a build that has the status line, add `mcp__kaoiro__set_status_line` and
`mcp__kaoiro__read_status_line` to the `allowed_tools` of each such peer;
otherwise each of its status updates asks the operator for approval. Codex and
Antigravity peers need no change
([inter-agent tool authorization](../reference/security/inter-agent-tool-authorization.md)).

For action-needed markers, add `mcp__kaoiro__raise_action_needed` and
`mcp__kaoiro__withdraw_action_needed` to an explicit Claude `allowed_tools`
list if that peer should use them without a permission prompt.

For work reads, the Claude defaults include `mcp__kaoiro__work_status`,
`mcp__kaoiro__work_op_result` and `mcp__kaoiro__delivery_status`. With an
explicit list, add only the names that peer should use without a prompt.
An empty list also replaces the defaults. Server access checks still apply.

For [state sheet reports and panels](../reference/inter-agent/state-sheets.md), restart
each agent once after the update and reload the dashboard. For a Claude
Code peer with an explicit list, add `mcp__kaoiro__sheet_target`,
`mcp__kaoiro__report_state` and `mcp__kaoiro__put_panel` as needed to allow
them without a prompt. Report-only clients cannot display panels.

### 4.8 Agent conversation tools

Add `mcp__kaoiro__list_conversations` to an explicit Claude `allowed_tools`
list to keep the normal auto-allow behavior. `close_conversation` checks the
open list before shared approval; a definitely active conversation is refused
without that approval. Some engines can ask earlier. See
[conversation tools](../reference/inter-agent/conversations.md#agent-conversation-tools-issue-382).

When a rollback removes `conversation_tools: "v1"` from the wrapper-channel
join reply, both tools return `conversation_tools_unsupported` on rejoin.
They send neither conversation RPC. List calls return an error, so an agent
can distinguish a rollback from an empty conversation list. The normal
done exchange remains available.
See [agent conversation tools](../reference/inter-agent/conversations.md#agent-conversation-tools-issue-382).

## Dashboard delivery compatibility

A server rollback without the `action_marker: "v1"` join capability hides
the dashboard's marker UI and disables the marker tools without emitting
an unsupported wrapper event. A server without `action_marker_clear: "v1"`
cannot clear one marker. It clears markers when it relays an instruction,
all of the peer's when the client omits `action_marker_ids`.

A server rollback without the `status_line: "v1"` join capability makes
`set_status_line` and `read_status_line` return `status_line_unsupported`
without pushing `status_line_set` or `status_line_get` and without crashing or
reconnecting the wrapper channel. Rolling back only the server to an
intermediate build that implements status lines without advertising
`status_line: "v1"` also keeps the connection alive while returning
`status_line_unsupported` until both server and runner are restored to the same
SHA (§4.2).

The dashboard requires `delivery_policy_control: "v1"` in the lobby join
reply. A server rollback that omits it leaves policy readable where a safe
view exists but disables API actions; a rejoin clears previous readiness.
An old wrapper without policy-ack support has no live switch. An old runner,
or a register whose optional launch metadata was omitted for size, shows the
same unconfirmed launch hint and leaves ordinary launch available. See the
[display table](../reference/ui/delivery-controls.md).

Stored off survives dashboard reload, same-ID restore/resume and runner
re-registration. Rolling back to a server that does not implement policy
cannot promise enforcement. Restoring a lower server revision resets the
client's revision floor, but does not reset a live wrapper's high-water mark.
Use the existing [delivery-policy revision recovery](#delivery-policy-revision-recovery)
procedure, including its wrapper restart boundary; dashboard confirmation
must follow the new owner's exact ack, not the save reply.

## See Also

- [Multi-host deployment architecture](../architecture/deployment.md).
- [Server deploy configuration](../reference/configuration/server-deploy.md).
- [Transactions and identity](../reference/deployment/transactions-and-identity.md).
- [Server install runbook](server-install.md).
- [Production deployment manual](production.md).
- [High-risk change release](high-risk-change-release.md).

## Build-format rollback safety

Immediately before STOPPING, and before a destructive rollback, deploy reads
the target image's baked `build_identity_formats` and a fresh bounded snapshot
of connected runner/wrapper identities. Incompatible or unavailable
observations refuse before mutation. Docker exec has an outer timeout and both
registry calls have inner timeouts; refusal releases the deploy lock. A
non-destructive rollback skips this check: it restarts the container that ran
before the transaction, on the same image, so runner identity is re-checked
only by the next update's gate.

`--fleet-stopped` is a separate explicit operator declaration that the affected
fleet is stopped. Maintenance or restore approval does not imply it. Use the
reviewed execution card to stop/revert incompatible runners/wrappers before
rolling back a server that predates the reader bridge. Invalid target image
identity is never waived. Server DONE alone does not establish fleet completion;
perform the [deployment completion checks](build-identity-and-release-tags.md#deployment-completion-and-legacy-descriptors).

### Compose overrides during updates and recovery

The update transaction supports `server/docker-compose.yaml` plus the same directory's
`docker-compose.override.yml` (preferred) or `docker-compose.override.yaml`. Both override names
are ignored by Git; keep their contents out of commits. Other Compose discovery names and
`COMPOSE_FILE` / `COMPOSE_ENV_FILES` selection are refused during forward prepare/resume.
The `.env` selector-name check is conservative and also rejects mentions in comments or values.

Prepare keeps a private mode-0600 override copy and records ordered input paths and SHA-256 hashes
in `recovery_plan.compose_files` and `target_plan.compose_files`. Transaction directories follow
the process umask; directory privacy is not promised. Retained transactions retain the private copy,
which can contain secrets; rolled-back transactions are not automatically pruned.
A refusal before the first journal write can leave a transaction directory containing the copy.
The refusal identifies the directory directly or through its captured-copy path. After the failed
CLI process has exited, a directory with no `journal.json` may be removed manually. Preserve any
directory with a journal and use its recorded recovery procedure instead.

Forward checks compare live selection/bytes and the actual default-discovery render with the
explicit saved-input render, after build and preparation and immediately before stop and start.
A drift refusal names the saved copy and offers two exits: restore the original inputs and resume
the recorded update, or use the transaction's rollback command. A refusal before start can leave
the old container stopped; follow that rollback guidance rather than starting an unverified target.

Destructive rollback uses explicit saved inputs, never current override discovery or forward selector
checks. It still verifies recorded file/render hashes, `.env`, image, archive, container and fleet
bindings. Removing or editing a live override does not replace the saved recovery input. Legacy
records without `compose_files` remain base-only: forward refuses a later override, and destructive
rollback recreates without it. If the historical ambient target render differs from base-only,
rollback refuses rather than guessing uncaptured override bytes. Missing legacy plan identity does
not prevent status from reading the record; an operation requiring that identity refuses at use.

Include/extends are accepted only when actual default and explicit rendering agree. Referenced
files and bind-source contents are not recursively copied or independently hash-bound; this is the
same limit as the base Compose plan. Existing deployment locks serialize cooperating CLI actions,
not out-of-band configuration edits.
