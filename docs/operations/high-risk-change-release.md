---
title: High-risk change release
description: How to tell whether a change can stop the agents that would fix it, what to prepare first, the production-shape start gate for the runner, bulk restoration, and recovery when every agent has stopped.
status: accepted
last_updated: 2026-12-08
related: [deployment]
---

# High-risk change release

**Status.** Accepted as a procedure by the operator
([issue #240](https://github.com/sakuraiyuta/kaoiro/issues/240#issuecomment-6063195371),
[answers Q1–Q5](https://github.com/sakuraiyuta/kaoiro/issues/240#issuecomment-6064701974)).
The start gate in section 3 was measured on 2026-10-09
([evidence](../evidence/deployment/high-risk-change-start-gate.md)), before the
Grok variables were added to its `blind` list.
The operator removed the staged turn check from this procedure
([decision](https://github.com/sakuraiyuta/kaoiro/issues/709#issuecomment-6648103777)).

This page answers one question: *can the change I am about to ship, or review,
stop the agents that would repair it, and if so what do I prepare and in what
order do I ship it?* It covers changes to the wrapper and the runner. The
operator runs the procedure; agents may help, but no step depends on an agent
being alive.

Why it exists: agents here rewrite the wrapper and runner that run them. A
defect in the wrapper's turn lifecycle
([issue #239](https://github.com/sakuraiyuta/kaoiro/issues/239): every Claude
turn aborted right after start) or in the runner's start shim
([issue #249](https://github.com/sakuraiyuta/kaoiro/issues/249): the runner
failed with exit 78 for 35 minutes) removes the agents that would fix it, and
both passed review and green tests.

**Out of scope.** Changes to the server path that live wrappers use (join,
channel, authentication, delivery) are not covered: a server-only update does
not stop live wrappers, so the runner restart procedure in section 4 does not
apply. Follow [Server update and rollback](server-update-and-rollback.md) for
those. When a server change must ship with a wrapper change, follow
[Coordinated server and wrapper updates](runner-update-and-rollback.md#coordinated-server-and-wrapper-updates).

## 1. Is the change high risk?

A change is high risk if the answer to either question is yes.

- **FS (fleet start).** Can it keep the runner process from starting, or from
  staying up?
- **TL (turn lifecycle).** Can it keep a wrapper from starting, or from
  completing one turn on the default wiring (accepting input, handling
  approvals, running the turn, returning the reply)?

**The two questions decide; the paths below are examples.** A change outside
the list that answers yes is high risk; being outside the list is never a reason
to treat a change as ordinary. A change inside the list that a reviewer judges,
with a written reason, to answer no to both questions may be treated as
ordinary. When unsure, treat it as high risk.

To test a diff against the list, run both commands. Any output makes the change
a candidate.

```sh
# FS: the runner starts and stays up
git diff --name-only <base>..<head> -- \
  'runner/deploy/**' \
  scripts/build-runner-tarball.sh scripts/build-release-manifest.mjs \
  runner/scripts/build-release-bundle.mjs scripts/write-codex-native.mjs \
  scripts/build-identity.mjs scripts/with-build-identity.mjs \
  runner/src/kaoiro.ts runner/src/engines.ts \
  runner/src/spawn.ts runner/src/supervisor.ts runner/src/cli.ts \
  runner/src/runner-cli.ts runner/src/config.ts runner/src/config-watcher.ts \
  runner/src/transport.ts runner/src/args.ts runner/src/delivery-settings.ts \
  runner/src/external-engines.ts runner/src/grok_acp_probe.ts \
  runner/src/permission_ceiling.ts runner/src/resume_snapshot.ts \
  wrapper/core/src/recovery_checkpoint.ts wrapper/core/src/self_command.ts

# TL: a wrapper starts and completes a turn
git diff --name-only <base>..<head> -- \
  runner/src/kaoiro.ts runner/src/engines.ts wrapper/core/src/self_command.ts \
  'wrapper/*/src/host.ts' 'wrapper/*/src/cli.ts' \
  'wrapper/*/src/turn_watchdog.ts' \
  'wrapper/*/src/inter_agent_turn_coordinator.ts' \
  wrapper/core/src/transport.ts wrapper/core/src/phoenix_socket.ts \
  wrapper/core/src/claude_scheduler.ts wrapper/core/src/delivery_recovery.ts \
  wrapper/core/src/args.ts wrapper/core/src/recovery_checkpoint.ts \
  wrapper/agent-common/src/state.ts wrapper/agent-common/src/inter_agent.ts \
  wrapper/agent-common/src/pending.ts wrapper/agent-common/src/approval_gate.ts \
  wrapper/agent-common/src/delivery_modes.ts \
  runner/src/antigravity-auth.ts \
  wrapper/codex/src/startup.ts wrapper/codex/src/app_server_host_runtime.ts \
  wrapper/codex/src/app_server_input.ts wrapper/codex/src/app_server_session.ts \
  wrapper/codex/src/app_server_transport.ts wrapper/codex/src/app_server_rpc.ts \
  wrapper/codex/src/app_server_steer.ts wrapper/codex/src/tool_home.ts \
  wrapper/agent-common/src/acp/connection.ts wrapper/agent-common/src/acp/session.ts \
  wrapper/agent-common/src/toolhost.ts wrapper/agent-common/src/question.ts \
  wrapper/agent-common/src/reply_basis.ts wrapper/codex/src/toolhost.ts \
  wrapper/claude-code/src/inter_agent_sdk.ts \
  wrapper/grok/src/acp/connection.ts wrapper/grok/src/acp/session.ts \
  wrapper/grok/src/grok/process.ts \
  wrapper/antigravity/src/generation.ts wrapper/antigravity/src/customization.ts \
  wrapper/antigravity/src/hook_gate.ts wrapper/antigravity/src/permission_relay.ts \
  wrapper/antigravity/src/cell_mapping.ts wrapper/antigravity/src/stop_answer.ts
```

Changes to the central tag-domain definition (`scripts/build-identity.mjs`,
`runner/src/build_identity_domain.ts`, `wrapper/core/src/build_identity_domain.ts`)
are FS changes; see [Build identity and release tags](build-identity-and-release-tags.md).

No path rule catches a change to the pinned version of an engine SDK, CLI or
native binary (`package.json` and the lockfile). Treat it as high risk for
every affected engine.

Keep the list current: when a module joins the start path or the turn path
permanently, add it here. Listing every module the runner loads at start would
include almost every file and erase the distinction, so the list names the
modules that decide whether the fleet starts or a turn completes.

Which engines does the change affect? A standby can help only if it is alive
under a different runner; it is never a substitute for the operator's plan.

| Where the change is | Engines affected | Standby agent of another engine |
|---|---|---|
| `wrapper/claude-code/**` | claude-code | codex or antigravity on another runner |
| `wrapper/codex/**` | codex | claude-code or antigravity on another runner |
| `wrapper/antigravity/**` | antigravity | claude-code or codex on another runner |
| `wrapper/grok/**` | grok | claude-code, codex or antigravity on another runner |
| `wrapper/core/**`, `wrapper/agent-common/**`, `runner/**`, a pin change | all | None; plain shell only |

An agent under the same runner stops when the runner stops, so it is never a
standby. If no standby agent exists, write "plain shell only" on the card in
section 2.

## 2. Before you start

Fill this card before you switch anything and record the answers in the tracker
of the change. Nothing here is a standing facility: you prepare it for this
change and discard it afterwards. The operator does the work.

| # | Check |
|---|---|
| B1 | The operator can open a shell on the runner host and on the server host without an agent, and has actually done so. The runner unit belongs to a user manager, so use the runner user's own login (`systemctl --user` must work). |
| B2 | The rollback targets are resolved and written down: the release ids that `current` and `previous` point to. If the update changes a Codex native pin, the way back crosses it (see [Codex native changes](runner-update-and-rollback.md#codex-native-changes)). |
| B3 | If the same update deploys the server: the last good transaction id, and the recovery archive exists ([Server update and rollback](server-update-and-rollback.md#44-failure-handling)). |
| B4 | The rollback commands are written with resolved values, not placeholders, in a note that does not live in an agent's session. The note holds no secret. |
| B5 | For a change confined to one engine: a standby agent of another engine, alive under a different runner, is named and idle. Otherwise write "plain shell only". |
| B6 | Decide in advance how the operator will respond to a failed update, runner start, identity or connectivity check, and prepare the rollback procedure. |
| B7 | The runner unit stops every process it started on restart: `systemctl --user show -p KillMode --value kaoiro-runner` prints `control-group`. If it prints anything else, an old wrapper could survive the restart; stop and do not proceed. |

The break-glass order is: (1) the operator's plain shell, which is always
enough and is the only means when the runner cannot start; (2) a standby agent
of another engine, only as described in B5.

## 3. Production-shape start

A change that answers yes to FS is not complete until the start shim and its
verifier have started once in the **shape production runs**, on **production's
own config, env and Node**, in an environment that carries **no inherited
settings**. Issue #249
shipped because the test fixtures only built the shape of a built release while
production ran from a repo checkout.

1. Read the production shape from the host, not from memory:
   `systemctl --user show -p ExecStart --value kaoiro-runner`. A shim under
   `<install-root>/current/deploy` is the release layout; one under
   `<repo>/runner/deploy` is checkout-direct
   ([Deployment forms](runner-install.md#deployment-forms-issue-219-adr-0018)).
2. Release layout: install the candidate tarball into a throwaway install root
   and switch it, then pass the throwaway root's
   `current/deploy/kaoiro-runner-launch.sh` to the gate. The tarball comes from
   [Creating distribution tarballs](runner-install.md#creating-distribution-tarballs):

   ```sh
   <deploy-dir>/kaoiro-runner-install.sh <tarball> --install-dir <tmp-root>
   <deploy-dir>/kaoiro-runner-switch.sh <release-id> --install-dir <tmp-root>
   ```

   The install prints the release id on stdout, and the switch prints the id
   that `current` now names. That id is the `<expected-release-id>` below.
   The candidate must carry a landing or release tag: the switch refuses an
   untagged build with exit 78. To rehearse before the tag exists, pass
   `--allow-dirty` to the switch in the throwaway root only. When rehearsing wrapper
   operations, acquire the fixture's pins in its isolated engine store.
   This start check exercises the runner and shim through connection setup.
3. Save the block below as a file (`gate.sh`) and run it with `sh gate.sh
   <launch-shim> <expected-release-id>`. It is a script: it uses `exit`, so
   pasting it into an interactive shell would close that shell. **Do not go on to
   section 4 until it exits 0.** `<expected-release-id>` must be the candidate's
   full 40-character release id.

```sh
# gate.sh <launch-shim> <expected-release-id>   (exit 0 only if every check holds)
set -u
shim=$1; rev=$2; port=59999; url="ws://127.0.0.1:$port/runner"
svc=kaoiro-runner                                           # the unit's name (--service)
prod="${XDG_CONFIG_HOME:-$HOME/.config}/kaoiro"            # production settings: read only
fail() {
  echo "GATE STOP: $1"
  # keep the probe dir if the start ran: its stderr can quote config values, so read it locally
  if [ -n "${probe:-}" ] && [ -s "$probe/err" ]; then echo "stderr kept at: $probe/err"
  elif [ -n "${probe:-}" ]; then rm -rf -- "$probe"; fi
  exit 1
}
# Env names, by rows of runner/src/behaviour-settings.ts.
# runner/test/behaviour-docs.test.ts keeps these in step with that file.
# carry: copied at start; the runner validates those with a row
# in behaviour-settings.ts
carry='KAOIRO_CLAUDE_TURN_WATCHDOG_(INACTIVITY|ABORT_GRACE)_MS|KAOIRO_WRAPPER_PERMISSION_TIMEOUT_MS|KAOIRO_RUNNER_LOG_PHOENIX_HEARTBEATS'
# blind: validated only for an enabled engine, which the fixture does not enable
blind='KAOIRO_CODEX_(TURN_WATCHDOG_(INACTIVITY|ABORT_GRACE)_MS|APPROVAL_AXIS)|KAOIRO_ANTIGRAVITY_(TURN_WATCHDOG_(INACTIVITY|ABORT_GRACE)_MS|TOOL_TIMEOUT_MS|EPOCH_IDLE_MS)|KAOIRO_GROK_TURN_WATCHDOG_(INACTIVITY|ABORT_GRACE)_MS'
# paths: would make the shim read other settings than the default directory's
paths='KAOIRO_RUNNER_(DIR|CONFIG|ENV)'
# one strict grammar for the carried lines, used to copy AND to check
val='[A-Za-z0-9._:/+-]*'; dq='"'; sq="'"
assign="($carry)=($val|$dq$val$dq|$sq$val$sq)"
envlines() { grep -Ev '^[[:blank:]]*#' "$prod/runner.env"; }
# --- preconditions (nothing has started yet)
printf '%s' "$rev" | grep -Eq '^[0-9a-f]{40}$' || fail "release id is not a clean 40-hex id (-dirty fails)"
if [ ! -r "$prod/runner.config.json" ] || [ ! -r "$prod/runner.env" ]; then fail "production config/env unreadable"; fi
unit_env=$(systemctl --user show -p Environment -p EnvironmentFiles -p PassEnvironment --value "$svc") || fail "cannot read the unit's environment properties"
[ -z "$unit_env" ] || fail "the unit sets Environment=, EnvironmentFile= or PassEnvironment=; read them by hand, since they can change the paths and Node this gate assumes"
sh -n "$prod/runner.env" 2>/dev/null || fail "production env is not valid shell"
[ -z "$(ss -ltnH "sport = :$port")" ] || fail "port $port is not free"
n=$(envlines | grep -Ec "$paths")
[ "$n" -eq 0 ] || fail "$n production env line(s) name KAOIRO_RUNNER_DIR/CONFIG/ENV; production does not run the default settings this gate reads"
n=$(envlines | grep -Ec "$blind")
[ "$n" -eq 0 ] || fail "$n production env line(s) set a Codex, Antigravity or Grok variable that this gate cannot validate (the fixture enables only claude-code); move it to its runner.config.json key, where it is validated"
# every non-comment line that names a carried variable must be a strict assignment
n=$(envlines | grep -E "$carry" | grep -Evc "^(export +)?$assign\$")
[ "$n" -eq 0 ] || fail "$n production env line(s) name a carried variable outside NAME=VALUE (value $val, optionally in one pair of quotes)"
# production Node: sourced from the user manager's PATH, the way the unit's shim resolves it (prints a path only)
mgr_path=$(systemctl --user show-environment | sed -n 's/^PATH=//p')
[ -n "$mgr_path" ] || fail "cannot read PATH from the user manager"
node_bin=$(env -i HOME="$HOME" PATH="$mgr_path" sh -c 'set -a; . "$1" >/dev/null 2>&1; command -v "${KAOIRO_NODE:-node}"' sh "$prod/runner.env")
case $node_bin in /*) [ -x "$node_bin" ] || fail "node is not executable";; *) fail "node is not an absolute path";; esac
probe=$(mktemp -d /tmp/kaoiro-start-gate.XXXXXX) || fail "mktemp"
host="start-gate-$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')"
mkdir "$probe/conf" "$probe/home" "$probe/work"
# --- fixture config: the production config, with ONLY the four connection keys replaced
"$node_bin" -e 'const fs=require("fs");const [s,d,h,u,w]=process.argv.slice(1);
  const c=JSON.parse(fs.readFileSync(s,"utf8"));
  Object.assign(c,{host_id:h,server_url:u,cwd_allowlist:[w],capabilities:["claude-code"]});
  fs.writeFileSync(d,JSON.stringify(c),{mode:0o600})' \
  "$prod/runner.config.json" "$probe/conf/runner.config.json" "$host" "$url" "$probe/work" || fail "fixture config"
# --- fixture env: a dummy token + the strict carried assignments (never token/PATH/CODEX_HOME/URL)
{ printf 'KAOIRO_RUNNER_TOKEN=dummy\n'
  grep -E "^(export +)?$assign\$" "$prod/runner.env" | sed -E 's/^export +//'; } > "$probe/conf/runner.env"
chmod 600 "$probe/conf/runner.env"
if grep -Evq "^(KAOIRO_RUNNER_TOKEN=dummy|$assign)\$" "$probe/conf/runner.env"; then
  fail "fixture env holds a line outside the strict grammar"; fi
echo "env variables copied into the start gate (names only;" \
  "the runner validates those with a row in behaviour-settings.ts):"
sed -n -E 's/^([A-Z0-9_]+)=.*/  \1/p' "$probe/conf/runner.env" | grep -v '^  KAOIRO_RUNNER_TOKEN$'
# --- start, with the environment fixed
env -i HOME="$probe/home" PATH=/usr/bin:/bin KAOIRO_NODE="$node_bin" \
  KAOIRO_RUNNER_DIR="$probe/conf" KAOIRO_RUNNER_CONFIG="$probe/conf/runner.config.json" \
  KAOIRO_RUNNER_ENV="$probe/conf/runner.env" KAOIRO_RUNNER_SERVER_URL="$url" \
  timeout -k 2 8 sh "$shim" 2> "$probe/err" >/dev/null
code=$?
# --- checks
[ "$code" -eq 124 ] || fail "exit is $code, expected 124"
want="runner: host=$host rev=$rev connecting to $url"
[ "$(grep -Fxc -- "$want" "$probe/err")" -eq 1 ] || fail "the resolved-host line is not present exactly once"
[ "$(grep -c '^runner: host=' "$probe/err")" -eq 1 ] || fail "more than one runner: host= line"
rm -rf -- "$probe"; echo "GATE PASS"
```

4. Checkout-direct: run the same block with the checkout's
   `runner/deploy/kaoiro-runner-launch.sh` as the shim and the checkout's HEAD
   as the id. A dirty checkout puts `-dirty` in `rev=`, so the block stops.
5. Leave evidence in the tracker: the layout, the release id, the block's exit
   status, and the one `runner: host=` line it matched (values stay out).

The four-key override selects only `claude-code` before discovery. Even if
the copied configuration lists external engines, none runs during this gate.
Test configured external commands separately with their capability enabled.

What the block fixes:

- **Environment.** The start runs under `env -i`. Only `HOME` (an empty
  throwaway directory), `PATH=/usr/bin:/bin` and `KAOIRO_NODE` survive, plus the
  four settings passed explicitly: `KAOIRO_RUNNER_DIR`, `KAOIRO_RUNNER_CONFIG`,
  `KAOIRO_RUNNER_ENV` and `KAOIRO_RUNNER_SERVER_URL`. Everything else is
  dropped: inherited `KAOIRO_RUNNER_*`, `CODEX_HOME`, `XDG_*`, the production
  token, and the `PATH` that `runner.env` would add.
- **Config.** The fixture is the production `runner.config.json` with only
  `host_id`, `server_url`, `cwd_allowlist` and `capabilities` replaced. Every
  other block is production's, so the candidate's loader validates production's
  values at the real entry point (shim, verifier, `dist/kaoiro.mjs`). The host id is
  random and never collides with a real host, and the server URL points at a
  closed local port, so nothing registers with the real server.
- **Env.** The fixture env holds a dummy token and the production env
  variables of `claude-code` and of the runner itself that the runner still
  reads, copied by name: the two `KAOIRO_CLAUDE_TURN_WATCHDOG_*` variables,
  `KAOIRO_WRAPPER_PERMISSION_TIMEOUT_MS` and
  `KAOIRO_RUNNER_LOG_PHOENIX_HEARTBEATS`. The runner validates each of them. One strict line grammar is
  used to copy and to check: `NAME=VALUE` (optionally after `export`), with
  `VALUE` limited to `[A-Za-z0-9._:/+-]*`, optionally inside one pair of
  matching quotes. A production line that names such a variable in any other form (a
  `;`, a `$(...)`, leading blanks, two assignments on one line) stops the gate
  before the start instead of being copied or dropped silently. The token,
  `PATH`, `CODEX_HOME` and the URL are never copied. The copied names (never
  values) are printed.
- **Variables the gate cannot check.** The runner validates a Codex,
  Antigravity or Grok behaviour variable only for an enabled engine, and the fixture
  enables only `claude-code`. A production env line that sets one of them stops
  the gate, with the advice to move it to its `runner.config.json` key: config
  blocks are validated for every engine, so the gate does check them there. A
  line that names `KAOIRO_RUNNER_DIR`, `KAOIRO_RUNNER_CONFIG` or
  `KAOIRO_RUNNER_ENV` also stops the gate, because production would then read
  other settings than the default directory's. The three name lists at the top
  of the block follow the rows of `runner/src/behaviour-settings.ts`; when a row
  is added or changed there, update them, as with the path list in section 1.
- **Node.** Resolved the way the shim does after sourcing `runner.env`, from the
  user manager's `PATH` (`systemctl --user show-environment`) rather than the
  operator's shell. If that resolves to a version-managed shim that cannot run
  with an empty `HOME`, the verifier exits 78 and the gate stops; give such a
  host `KAOIRO_NODE` as an absolute path in `runner.env`.
- **Preconditions.** A clean 40-hex release id, readable production config and
  env, a unit with no `Environment=`, `EnvironmentFile=` or `PassEnvironment=`
  of its own (any of them can change the default paths or Node that the gate
  assumes), a free port, an env file that is valid shell.
- **Checks.** The start must end by `timeout` (exit 124) with exactly one
  `runner: host=<probe host> rev=<id> connecting to <closed port URL>` line. A
  failure keeps the probe's stderr in the throwaway directory (it can quote
  config values) and prints only its location; read it locally and delete the
  directory. Never paste it into a tracker unreviewed.

Two properties are guarded, by different checks:

- **The start cannot be redirected by a production line.** The strict copy
  alone is enough: a line such as `NAME=0; KAOIRO_RUNNER_SERVER_URL=...` is not
  copied. The fixture-content check overlaps it, and the post-start line check
  is the backstop. `env -i` and the explicit URL are not the guarantee: the
  shim sources the env file, and an assignment there overrides the explicit
  environment.
- **No line the gate claims to check is dropped silently.** Only the
  production-line checks (the strict-assignment check and the stops under
  "Variables the gate cannot check") guard this. Without them a near-miss line
  is not copied and the gate passes without having validated it.

What the gate covers: layout, shim, verifier, every config block, the env
variables of `claude-code` and of the runner itself (the copied ones above), and
Node. What it does not cover:

- Native probes (`agy` and the Grok catalog), skipped on purpose because the fixture
  enables only the `claude-code` capability. The runner neither reads nor
  validates a behaviour variable of an engine that is not in `capabilities`
  ([Behaviour settings](../reference/configuration/runner.md#behaviour-settings)),
  which is why such an env variable stops the gate instead of being passed
  unchecked.
- Wrapper spawn, a real connection and registration, and any model turn.
  Connectivity and actual turns must be observed after restoration (section 4).
- macOS: the block uses `ss` and `systemctl --user`, and was measured on Linux
  only.

## 4. Release and restore the fleet

1. Run the gate in section 3 for FS changes; it is recommended for TL changes.
   Stop if the gate or artifact verification fails; do not switch.
2. Confirm every agent is idle and B7 holds, then switch and restart using
   [Subsequent updates](runner-update-and-rollback.md#462-subsequent-updates).
   Use the detached updater when the caller runs under the runner and wait for
   the worker's actual result. If peer input arrives between reset and stop,
   repeat preparation or stop immediately after join. Do not restore anyone yet.
3. Once the journal shows the runner's `runner: host=... connecting to ...`
   line, confirm no old wrapper survived:

   ```sh
   systemctl --user status kaoiro-runner --no-pager -l |
     grep -cE 'dist/kaoiro\.(m)?js wrapper |node_modules/\.pnpm/@kaoiro\+'
   ```

   The count must be 0. The first pattern matches a wrapper started through
   the kaoiro entry
   ([ADR-0076](../adr/0076-single-kaoiro-entry-point.md)), the second one
   started by an older release from its package file. Run it again just before
   restoration. Confirm all agent tiles are offline and the runner has
   received no `spawn` since start. Run this block as one unit. Continue
   only when it prints 0 and exits 0. Any other result is a stop. The
   block runs in its own shell, so a later command in the session still
   runs after a failed block.

   ```sh
   sh <<'EOF'
   set -u
   ts=$(systemctl --user show \
     -p ActiveEnterTimestamp --value kaoiro-runner)
   systemctl_status=$?
   if [ "$systemctl_status" -ne 0 ] || [ -z "$ts" ]; then
     printf '%s\n' \
       "stop: ActiveEnterTimestamp unavailable (status ${systemctl_status})" >&2
     exit 1
   fi
   journal_out=$(mktemp)
   mktemp_status=$?
   if [ "$mktemp_status" -ne 0 ] || [ -z "$journal_out" ]; then
     printf '%s\n' \
       "stop: mktemp failed (status ${mktemp_status})" >&2
     exit 1
   fi
   trap 'rm -f "$journal_out"' EXIT
   # Check journalctl's own status before counting. A pipe into grep
   # would hide a failed journalctl, including partial output.
   journalctl --user -u kaoiro-runner --no-pager \
     --since "$ts" >"$journal_out"
   journal_status=$?
   if [ "$journal_status" -ne 0 ]; then
     printf '%s\n' \
       "stop: journalctl status ${journal_status}; spawn count not accepted" >&2
     exit 1
   fi
   # Exit 1 from grep -c means no match, so the count is 0.
   # Any other nonzero status is an error and is not a count.
   spawn_count=$(grep -c 'phoenix receive:.*spawn' "$journal_out")
   grep_status=$?
   if [ "$grep_status" -eq 1 ]; then
     spawn_count=0
   elif [ "$grep_status" -ne 0 ]; then
     printf '%s\n' \
       "stop: grep status ${grep_status}; spawn count not accepted" >&2
     exit 1
   fi
   case "$spawn_count" in
     ''|*[!0-9]*)
       printf '%s\n' \
         "stop: spawn count is not a decimal integer" >&2
       exit 1
       ;;
   esac
   if [ "$spawn_count" -ne 0 ]; then
     printf '%s\n' "stop: spawn count is ${spawn_count}" >&2
     exit 1
   fi
   printf '%s\n' 0
   EOF
   ```

   These are read-only observations of the unit's cgroup
   and journal; do not list and kill host processes. Stop and report an
   unexpected wrapper, spawn or tile state.
4. Check the runner's registered identity against the reviewed target using
   [build identity](build-identity-and-release-tags.md#coordinated-production-builds)
   and the [connectivity checks](server-update-and-rollback.md#3-connectivity-checks).
   If the update, identity or connectivity check fails, stop before restoring
   and use the prepared [rollback procedure](runner-update-and-rollback.md#463-rollback).
   If rollback is refused or the state is uncertain, stop and preserve the
   records and snapshots for diagnosis.
5. Before bulk restore, inspect the offline list and confirmation count and
   decide how to handle any entry that should not be restored. Bulk restore
   sends a restore request for every offline entry and has no exclusion option.
   After confirmation, the requests are sent sequentially on a best-effort
   basis and cannot be stopped midway; a submitted request is not proof that
   the peer started ([ADR-0030](../adr/0030-agent-directory-and-explicit-restore.md)).
6. After dispatch, the operator checks each intended peer's tile for connection,
   offline status and error icons and repeats the runner connectivity checks.
   Record successful, failed or still-offline, and unresolved peers separately.
   Partial success is not a restored fleet. Inspect each failed peer's error and
   runner/server evidence; the operator decides whether to resolve its cause
   and retry that peer or use the prepared rollback. Do not delete a peer or its
   session to clear an error. Record the update and restoration results in the
   change tracker.

The operator observes errors or aborts in the first actual turns. If an engine
fails, record the engine and affected peers; the operator decides whether to
retry after resolving the cause or roll back using the existing procedure. Do
not mark that engine verified, or assume other engines are healthy. There is no
staged turn check: a defect in wrapper spawn, registration, native authentication
or turn lifecycle can affect multiple restored peers before it is observed.
The start gate and connectivity checks do not prove a model turn completed.
Bulk restore requests restoration of existing offline entries; it does not
exercise the ordinary path for spawning a brand-new agent, so a defect there
can remain undetected until the first new spawn.

A Codex pin change migrates the Codex home on its first start. Going back
across it is the exception in
[Codex native changes](runner-update-and-rollback.md#codex-native-changes)
and can lose Codex conversations. Before rollback, check how to handle shared
state written by restored peers, including the Claude home, Codex home and
state, and Antigravity session index, using the information prepared in B2 and
B3.

## 5. When every agent has stopped

Work from the operator's shell (B1) with the note from B4. Stop, switch and
start run as one success chain; if the switch is refused, the runner must stay
stopped. Pick the row by symptom. This page holds no rollback commands; the rows
link to them.

| Symptom | Likely layer | Go to |
|---|---|---|
| After an update the runner unit is `failed` with exit 78 | Start shim, verifier, config or Node. Read the journal line printed before the exit; the exit covers several causes and the message has misled before (issue #249) | [Rollback](runner-update-and-rollback.md#463-rollback), then diagnose offline |
| The runner is up but every agent aborts right after start, or no turn completes | A wrapper turn-lifecycle fault (TL) | [Rollback](runner-update-and-rollback.md#463-rollback); restore the agents afterwards |
| The rollback is refused (the Codex native differs) | A Codex native pin changed | [Codex native changes](runner-update-and-rollback.md#codex-native-changes); if Codex then fails on the migrated home, [fresh home](codex-home.md#fresh-home-after-going-back-across-a-native-change) |
| The server is unhealthy after the update | Server | [Server update and rollback § 4.4](server-update-and-rollback.md#44-failure-handling) and [Deployment troubleshooting](deployment-troubleshooting.md) |
| You cannot open a shell without an agent | B1 was not satisfied | Nothing here helps; B1 exists to prevent this |

## 6. Authors and reviewers

- **Author.** State in the change whether it is high risk, which question (FS,
  TL or both) and which engines. For FS, attach the gate evidence from step 5 of
  section 3, and identify the affected engines.
- **Reviewer.** Check the diff against both questions and the commands in
  section 1, not only against the author's statement. If the author calls a
  listed path ordinary, the written reason is part of the review. This page
  does not describe the review procedure itself.

## See Also

- [Runner update and rollback](runner-update-and-rollback.md): the update and
  rollback commands this page links to.
- [Server update and rollback](server-update-and-rollback.md) and
  [Production deployment manual](production.md).
- [Runner install and distribution](runner-install.md#verification): its
  single-shim check is the checkout-direct shape and does not pin the
  environment.
- [Deployment troubleshooting](deployment-troubleshooting.md).
- [Runner development](../contributing/runner-development.md).
- [Start gate evidence](../evidence/deployment/high-risk-change-start-gate.md).
- Issues [#239](https://github.com/sakuraiyuta/kaoiro/issues/239),
  [#249](https://github.com/sakuraiyuta/kaoiro/issues/249),
  [#240](https://github.com/sakuraiyuta/kaoiro/issues/240),
  [#555](https://github.com/sakuraiyuta/kaoiro/issues/555).
