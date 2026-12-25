---
title: Runner install and distribution
description: Build and distribute runner tarballs to agent hosts, install and switch releases, and run the runner as a systemd/launchd service.
status: accepted
last_updated: 2026-12-19
related: [deployment]
---

# Runner install and distribution

## 2. Deploy runners (multiple hosts)

Distribution uses OS/architecture-specific tarballs (issue #70, revised
2026-07-25 in [ADR-0018](../adr/0018-runner-distribution.md)). This page is
canonical for the full procedure and service setup (systemd user unit /
launchd LaunchAgent); the detailed build and per-host install/switch steps are
in [Creating distribution tarballs](#creating-distribution-tarballs) and
[Installation on the target host](#installation-on-the-target-host).
[Runner artifacts](../reference/deployment/runner-artifacts.md) is canonical
for layout; [Runner update and rollback](runner-update-and-rollback.md) is
canonical for updates and rollback.

For a disposable GPU host, follow the [attended Colab experiment](colab-opencode.md).

### Run as a service

Templates for systemd user units (Linux) and launchd LaunchAgents (macOS) ship
in `runner/deploy/`. See "Running as a service (systemd / launchd)" below for installation,
exit codes, and troubleshooting. In the release profile set `@@DEPLOY_DIR@@` to
`<install-root>/current/deploy`; starting the unit through the symlink is what
makes switching atomic. **Restarting a runner (including service restart) stops
all wrappers beneath it** (`supervisor.stopAll()` on SIGTERM), so
`systemctl --user restart` / `launchctl kickstart -k` with active agents
disconnects every agent on that host.

## Running as a service (systemd / launchd)

Service definitions for host residency are in [`deploy/`](../../runner/deploy) (issue #136).

**Initial installation is completed entirely with `kaoiro-runner-bootstrap.sh <tarball>`**
(issue #314): wizard (the only interactive step) → install → engine acquisition → switch → unit/plist placement →
enable/start in order. The OS is automatically detected via `uname -s` (systemd user
unit for Linux, launchd LaunchAgent for macOS). It is idempotent — if config already exists, it
skips the wizard (forced with `--reconfigure`, backing up existing config before overwriting),
and leaves identical service files in place. An active service with a
changed definition gets a manual restart hint.
A dangling `runner.config.json` or `runner.env` link also skips the wizard.
Repair it before `--reconfigure`, which refuses an unreadable backup source.
Use single-line install and configuration paths that do not start with
`-`. This includes environment overrides and defaults. Bootstrap also
rejects backslashes in the install root.

`--dry-run` renders in memory even on a fresh host. It compares an existing
destination byte for byte without placing files. A failed render or comparison
exits 70 and leaves the service file unchanged. On a real run, setup, install
and switch may already have completed. Inspect `current` and correct the
problem before retrying.

On development hosts, `kaoiro-runner-install.sh --allow-dirty` checks
both protected links
before replacing an existing dirty or unknown release. An unreadable or
malformed link (expected `releases/<id>`) stops replacement with 70.
A protected target is refused with 78. A concurrent update prevents replacement
with exit 75; a concurrent update started during replacement also exits 75.
The internal `--update-lock-held` option is for the updater only.

The individual scripts below support manual installation. Bootstrap is for
initial installation only.

> The canonical sources for **updating an already running deployment to a new version** are
> [docs/operations/server-update-and-rollback.md](server-update-and-rollback.md)
> (server side) and
> [docs/operations/runner-update-and-rollback.md](runner-update-and-rollback.md)
> (runner side). This section covers only the initial installation procedure. Updates involve shutdown order, DETS
> backup, and recovery on failure, so they are not described here.

| File | Purpose |
|---|---|
| [`deploy/kaoiro-runner-bootstrap.sh`](../../runner/deploy/kaoiro-runner-bootstrap.sh) | Single entry point for initial installation. wizard → install → engine acquisition → switch → unit/plist → enable/start |
| [`deploy/kaoiro-runner-launch.sh`](../../runner/deploy/kaoiro-runner-launch.sh) | Launch shim. Consolidates env file loading, config resolution, and `exec` |
| [`deploy/kaoiro-runner.service`](../../runner/deploy/kaoiro-runner.service) | systemd **user** unit (Linux) |
| [`deploy/com.kaoiro.runner.plist`](../../runner/deploy/com.kaoiro.runner.plist) | launchd **LaunchAgent** (macOS) |
| [`deploy/runner.env.example`](../../runner/deploy/runner.env.example) | Template env file for `KAOIRO_RUNNER_TOKEN`, etc. |
| [`deploy/kaoiro-runner-install.sh`](../../runner/deploy/kaoiro-runner-install.sh) | Installs tarball to `releases/<rev>/` (does not touch running releases) |
| [`deploy/kaoiro-runner-switch.sh`](../../runner/deploy/kaoiro-runner-switch.sh) | Atomically switches `current` / `--rollback` |
| [`deploy/kaoiro-runner-update.sh`](../../runner/deploy/kaoiro-runner-update.sh) | Performs build or download → install → engine acquisition → stop → switch → start → verify → prune in one go. Avoids self-termination with `--detach` |
| [`deploy/kaoiro-runner-common.sh`](../../runner/deploy/kaoiro-runner-common.sh) | Common logic sourced by the deploy scripts (install root resolution, lock, symlink swap) |

**Run as a user service** (not as a root system service). This is because the runner reads the
host user's `~/.claude` credentials and Codex home (`~/.codex`, or the
directory `CODEX_HOME` names in `runner.env`; see [Codex home for production](codex-home.md)) and spawns wrappers inside that user's repositories
([ADR-0023](../adr/0023-host-runner-architecture.md)).

**Do not write tokens in the unit/plist**. The launch shim reads from a 0600 env file.
`token` is also masked as `token=<REDACTED>` in Phoenix transport logs.

Because the env file is **`source`d** by the launch shim, its content must be valid shell syntax
(a series of `KEY=VALUE`, no whitespace around `=`, quotes around values containing
spaces). If the syntax is broken, the shim exits with 78 (see [Runner artifacts](../reference/deployment/runner-artifacts.md#restart-policy-and-exit-codes) "Restart
policy and exit codes"). **Mode 0600 is not checked by the shim** (because portable mode checks are OS-dependent and
would reject hosts using ACLs), so it must be ensured by operations.

### Common preparation

Run all of the following commands **at the repository root** (because paths are relative).

```sh
pnpm install --frozen-lockfile
pnpm -C wrapper build && pnpm -C runner build   # build dist/kaoiro.js

# Generating config with the setup wizard in runner/README.md is fastest:
./runner/deploy/kaoiro-runner-setup.sh

# When placing manually (Linux: ${XDG_CONFIG_HOME:-~/.config}/kaoiro,
#                        macOS: ~/Library/Application Support/kaoiro)
conf="${XDG_CONFIG_HOME:-$HOME/.config}/kaoiro"   # adjust as above on macOS
mkdir -p "$conf"
cp runner/runner.config.example.json "$conf/runner.config.json"
cp runner/deploy/runner.env.example "$conf/runner.env"
chmod 600 "$conf/runner.env"
# adjust host_id / server_url / cwd_allowlist in runner.config.json to the actual environment,
# and write KAOIRO_RUNNER_TOKEN in runner.env
```

[Runner configuration](../reference/configuration/runner.md) is canonical for
`server_url` in `runner.config.json`. Put the connection target in `server_url`
and keep `runner.env` for secrets such as `KAOIRO_RUNNER_TOKEN`.
`KAOIRO_RUNNER_SERVER_URL` is ignored; the runner connects to `server_url`.

[Setup wizards](../reference/configuration/setup-wizards.md) is canonical for the
items asked, destinations, and validation rules in `kaoiro-runner-setup.sh`.

### Deployment forms (issue #219, [ADR-0018](../adr/0018-runner-distribution.md))

**Source origin (where it is obtained from) and activation layout (how it is placed and
started) are separate axes**. The latter has only one form under the release profile,
determined by what is set in `@@DEPLOY_DIR@@`.

| Form | `@@DEPLOY_DIR@@` | Purpose |
|---|---|---|
| **Checkout-direct** | `<repo>/runner/deploy` | Manual launch during development only. The checkout is the live path directly |
| **Local-build release** | `<install-root>/current/deploy` | **Production**. Build tarball in repo and install as release |
| **GitHub release** | `<install-root>/current/deploy` | **Production**. Install a published release archive |

Production hosts use the release profile. The in-place-build risk and its
release-profile boundary are documented in
[Build and restart boundaries](../architecture/deployment.md#build-and-restart-boundaries).

[docs/operations/runner-update-and-rollback.md](runner-update-and-rollback.md)
is canonical for migration, update procedures, and rollback.

### Linux (systemd user unit)

**The following is an installation example for the release profile (production)**. Only
when manually launching during development with checkout-direct, replace
`$install_root/current/deploy` with `$PWD/runner/deploy`. It is for a first
install, when no unit exists yet. To change an existing unit, use
[Re-render the unit by hand](runner-update-and-rollback.md#464-re-render-the-unit-by-hand),
which never writes into the installed unit directly.

```sh
install_root="${XDG_DATA_HOME:-$HOME/.local/share}/kaoiro"
sed "s|@@DEPLOY_DIR@@|$install_root/current/deploy|" \
  runner/deploy/kaoiro-runner.service \
  > ~/.config/systemd/user/kaoiro-runner.service
systemctl --user daemon-reload
systemctl --user enable --now kaoiro-runner
sudo loginctl enable-linger "$USER"   # Enable boot start without login
```

- Status: `systemctl --user status kaoiro-runner`
- Logs: `journalctl --user -u kaoiro-runner -f`
- Forgetting `enable-linger` prevents starting at boot (starts only on login).
- Without `enable-linger`, verify "start → restart on failure" within a
  single SSH session: the user systemd instance restarts on every new
  connection and restarts enabled units with it, so timestamp changes across
  connections are not evidence of the `Restart=on-failure` /
  `RestartPreventExitStatus=78` policy firing. Observation and its limits:
  [runner user-systemd instance without linger](../evidence/deployment/runner-user-systemd-linger.md).

#### Out-of-memory kills

The unit sets `OOMPolicy=continue` (systemd 243 or later;
[issue #1571](https://github.com/sakuraiyuta/kaoiro/issues/1571)). Every
wrapper, engine CLI and agent tool command runs inside the runner unit's
cgroup. Under systemd's default (`stop`), one kernel OOM kill of any of them
would stop the whole unit and every agent on the host.

What the operator sees when the kernel OOM killer kills one process inside
the unit. The systemd reaction was measured with stand-in processes for
three victims: a tool command, a wrapper, and the runner
([evidence](../evidence/deployment/runner-oom-policy.md)). The engine CLI row
is inferred from those measurements, not measured. What a wrapper or an
engine does after the kill follows the runner code and was not measured with
real engines.

| Process killed | Result |
|---|---|
| An agent tool command | Only that process ends. The runner and every other agent keep running. The unit journal shows `A process of this unit has been killed by the OOM killer.` and no unit failure. How each engine reports the failed command was not measured. |
| An engine CLI | Inferred, not measured: systemd keeps the unit and every other agent running, as it did for the measured tool and wrapper kills. What that agent's wrapper does next was not analysed. The CLI's tool descendants can remain (see the known limit). |
| A wrapper | Every other agent keeps running. The runner relaunches the killed wrapper only when three conditions hold: recovery is allowed, the restart budget is not used up, and the launch succeeds. Otherwise that agent stays down ([wrapper-exit session recovery](../reference/protocol/runner-control.md#wrapper-exit-session-recovery)). |
| The runner's own process | Unchanged: the unit fails, every wrapper stops, and `Restart=on-failure` restarts the runner. The agents stay down until they are restored. |

**Known limit: a killed wrapper's descendants are not stopped.** When the
kernel kills a wrapper, its engine CLI and the tools that engine is running
are not terminated. If the runner relaunches the agent, it does so at once,
possibly on the same session, so the old processes can overlap the new
wrapper:

- they can keep using memory;
- they can keep writing to the same working tree;
- the relaunch can refuse recovery and leave that agent down.

Whether the same session can run twice was not measured. Under `stop`, the
unit stop removed these processes along with every agent. When the engine CLI
itself is killed, its tool descendants can remain in the same way.

`OOMPolicy` does not limit memory. A runaway process still drives the host
into memory pressure before the kernel kills it. Host-level memory
protection is tracked in
[issue #1574](https://github.com/sakuraiyuta/kaoiro/issues/1574).

A runner update does not rewrite an installed unit. What a host applies
depends on three things: its installed unit, any drop-ins, and the manager's
`DefaultOOMPolicy`. Check it with
`systemctl --user show -p OOMPolicy --value kaoiro-runner`. To apply a
template change on an existing host, use
[Re-render the unit by hand](runner-update-and-rollback.md#464-re-render-the-unit-by-hand)
before the update.

Measurements: [runner OOM policy](../evidence/deployment/runner-oom-policy.md).
Re-check procedure:
[OOM policy](runner-service-verification.md#oom-policy).

### macOS (launchd LaunchAgent)

macOS orchestration is unverified (follow-up issue
[#242](https://github.com/sakuraiyuta/kaoiro/issues/242)).
The release layout and install / switch work across operating systems, but operational validation
on a real host with `@@DEPLOY_DIR@@` pointing to `current/deploy` has not
been completed.

```sh
mkdir -p ~/Library/Logs/kaoiro
install_root="$HOME/Library/Application Support/kaoiro"
sed -e "s|@@DEPLOY_DIR@@|$install_root/current/deploy|" -e "s|@@HOME@@|$HOME|" \
  runner/deploy/com.kaoiro.runner.plist \
  > ~/Library/LaunchAgents/com.kaoiro.runner.plist
launchctl bootstrap gui/"$(id -u)" \
  ~/Library/LaunchAgents/com.kaoiro.runner.plist
```

- Stop / unload: `launchctl bootout gui/"$(id -u)"/com.kaoiro.runner`
- Restart: `launchctl kickstart -k gui/"$(id -u)"/com.kaoiro.runner`
- Logs: `~/Library/Logs/kaoiro/runner.log`
- `launchctl load` / `unload` are deprecated; use `bootstrap` / `bootout`
- Because plist does not expand `~` or shell variables, substitute with absolute paths before placing
- **launchd does not rotate logs**. On long-running hosts, add configuration to `newsyslog.d` or
  truncate periodically

### Verification

The launch shim can be tested alone before registering the service. This
procedure starts the shim from a repo checkout (the checkout-direct form) and does
not pin the inherited environment; the release layout with a fixed environment
is in [High-risk change release § 3](high-risk-change-release.md#3-production-shape-start).
**Set `server_url`
to an unreachable value and `host_id` to a value that does not collide with the
production environment**. Why both are required:

- Starting with `server_url` pointing to the real server registers with that server
- `HostRegistry.register/4` **overwrites** the entry keyed by `host_id` (also
  replacing `runner_pid`), and `drop/3` on disconnect **deletes the entry** by
  matching pid. Because the real runner does not re-register while maintaining
  its socket (`updateRegister` fires only on an engine catalog refresh), **connecting even
  momentarily with the same host_id deletes the real host's registration**. If
  `host_id` differs, overwriting does not occur even if `server_url` is mistaken

```sh
tmp=$(mktemp -d)
python3 - "$tmp/runner.config.json" <<'PY'
import json, sys, os
cfg = json.load(open("runner/runner.config.example.json"))
cfg["host_id"] = f"test-host-{os.urandom(3).hex()}"   # Avoid colliding with real environment
cfg["server_url"] = "ws://127.0.0.1:59999/runner"     # Make unreachable
cfg["cwd_allowlist"] = [os.getcwd()]
json.dump(cfg, open(sys.argv[1], "w"), indent=2)
PY
printf 'KAOIRO_RUNNER_TOKEN=dummy\n' > "$tmp/runner.env"
chmod 600 "$tmp/runner.env"
KAOIRO_RUNNER_DIR="$tmp" timeout 6 sh runner/deploy/kaoiro-runner-launch.sh
# Surviving while emitting connection errors is OK (exits with timeout's 124)
```

`timeout` is a GNU coreutils command, not installed by default on macOS.
Either replace with `gtimeout` from `brew install coreutils`, or omit `timeout` and
stop with Ctrl-C.

### Antigravity authentication

To launch an Antigravity agent or fetch its model catalog, declare the
authentication method explicitly in `antigravity.auth`. Personal sign-in
is opt-in. Existing Cloud configurations need no change
([release note](../release/v2026.12.01.1.md#antigravity-personal-sign-in)).

For Google Cloud ADC with a long-lived service account key:

1. Restrict the account to `roles/aiplatform.user` on the intended project.
   Keep the key in a directory accessible only to the runner user (0700),
   with file permissions 0600. Keep its contents out of logs and shell output.
2. Set `AGY_ADC_AUTH=true` and `GOOGLE_APPLICATION_CREDENTIALS` to the key
   path in the runner service environment. Set `antigravity.auth` to
   `google-cloud-adc`. Unset `GEMINI_API_KEY`. A readable user ADC file in
   the [default location](../reference/configuration/runner.md#antigravity-configuration)
   is also accepted when the explicit credential path is unset.
   At startup the runner removes `AGY_ADC_AUTH` and
   `GOOGLE_APPLICATION_CREDENTIALS` from its process environment and passes
   them only to Antigravity processes (the Antigravity wrapper, `agy`, and
   child tools `agy` runs), not to other engines or non-Antigravity probes.
   This prevents inheritance of these two variables by other engines and their
   tools, but it is not a confidentiality boundary
   against processes running as the same OS user (which can still read
   accessible credential files or `/proc/<pid>/environ` on Linux) and does not
   block default-location ADC lookup. Choose whether other engines should use
   the runner user's default ADC file or whether to leave it absent to avoid
   discovering the Antigravity key there. An engine cannot authenticate through
   an absent file; ADC discovery depends on that engine. Follow the
   [credential discovery choices](../reference/configuration/runner.md#antigravity-configuration)
   rather than treating an absent default file as an unconditional requirement.
   The runner reports extracted names once at startup without logging values.
3. Remove personal sign-in credentials from the runner user's home when
   switching to ADC. The measured CLI looked up both
   `~/.gemini/antigravity-cli/antigravity-oauth-token` and
   `~/.config/antigravity/credential-user-scope`. It also caches the project
   ID under `~/.gemini/antigravity-cli/cache/`.
4. To rotate the key, provision the replacement, switch the service to it,
   restart the runner, then revoke the old key. Revoke a suspected compromised
   key immediately.
5. Budget alerts do not cap expenditure. When notified, review project usage,
   the budget and its thresholds. To stop key use revoke it; unlink billing
   to stop billable use project-wide, affecting other uses of the project too.

For Google account sign-in select a Google Cloud project with Pay As You Go,
then declare `google-cloud-sign-in`. The operator verifies the project;
the runner cannot distinguish this method from a personal login.

For a personal subscription, use a runner that only the subscriber can
instruct, including through other agents. Sharing or pooling an individual
entitlement across users is prohibited. kaoiro does not check who owns the
subscription. Provision a separate OS account or isolated environment for
the runner with its own home and credential store. Leave Cloud credentials,
project selections and other accounts out of that environment.

For a personal sign-in launch kaoiro shows the account's Antigravity usage and
reset times on the peer ([ADR-0081](../adr/0081-antigravity-usage-read.md),
[issue #1340](https://github.com/sakuraiyuta/kaoiro/issues/1340)). The wrapper
runs `agy usage --json` as the runner user, once when it starts and after each
turn, at most every 10 minutes (30 minutes after a failure); it runs no model
turn. There is no setting that turns the read off: the `personal-sign-in`
declaration is the switch, and changing it changes how the peer signs in. Each
read adds one `agy` log file of about 14 KB under
`~/.gemini/antigravity-cli/log/` in the runner user's home, which `agy` does not
rotate; a peer adds at most 2 MB a day. Delete old files there when they matter.
A peer started without a model shows its usage after its first turn starts.

1. Stop affected agents before switching profiles. In the runner service
   environment, set `HOME` and unset `GEMINI_API_KEY`, `AGY_ADC_AUTH` and
   `GOOGLE_APPLICATION_CREDENTIALS`.
2. Launch the official `agy` interactively in that environment. In agy 1.5.21,
   select `1. Google OAuth` and complete the browser flow yourself.
3. First run `agy models` there to check sign-in. Set
   `"auth": "personal-sign-in"` in the runner's `antigravity` block and
   restart the runner. A catalog or a successful turn alone does not
   identify the payer. A profile containing both personal and Cloud
   credentials is unsupported: account selection is unverified.
4. If startup falls back to the snapshot or a turn fails with
   `antigravity_hooks_refused:timeout`, first check `agy models` as the
   runner user. Without a login, the pre-turn `/hooks` check can wait for
   sign-in and time out (30 seconds by default) before ACP starts.

To roll back, stop the personal agents, configure a valid Cloud method or
disable the engine, and restart the runner. Older runners reject the new value.

For Gemini API key authentication ([issue #1333](https://github.com/sakuraiyuta/kaoiro/issues/1333)):

**Warning: `agy` passes the key on.** `agy` exports the key to the commands,
hooks and MCP servers it starts, as it does when you set `GEMINI_API_KEY`
yourself. An agent that prints its environment puts the key into the
conversation, which kaoiro sends to the server and shows like any other tool
output. Use a separate key for this runner, limit its usage, and do not combine
it with an MCP server you would not give the key to.

1. Provision a single-line raw API key file readable only by the runner user
   (`0600`, regular file, not a symlink, owned by the runner OS user, 1–4096 bytes),
   for example under a `0700` directory. Do not type the key into a command, which
   would leave it in the shell history. Run the first block, then paste the key,
   press Enter, then Ctrl-D:

   ```sh
   install -d -m 0700 ~/.config/kaoiro
   (umask 077 && cat > ~/.config/kaoiro/antigravity-gemini-api-key)
   ```

   Run this only after the prompt is back. Pasted together with the lines above,
   it could end up in the key file:

   ```sh
   chmod 0600 ~/.config/kaoiro/antigravity-gemini-api-key
   ```

2. Ensure `GEMINI_API_KEY`, `AGY_ADC_AUTH=true`, and
   `GOOGLE_APPLICATION_CREDENTIALS` are **unset** in the runner service
   environment (and do not write the key into `runner.env`). Set
   `"auth": "gemini-api-key"` and `"api_key_file": "/path/to/antigravity-gemini-api-key"`
   in `runner.config.json`'s `antigravity` block, then restart the runner.
3. Verify the catalog. The list needs no real key:
   `GEMINI_API_KEY=placeholder agy --settings '{"modelProvider":"gemini"}' models`.
   Note that `agy usage --json` is unsupported with Gemini API keys, so rate-limit
   usage indicators are omitted in this mode.
4. **Key rotation and failure**: the wrapper reads `api_key_file` once per turn
   before spawning `agy acp`, so replacing the `0600` file takes effect on the
   next turn without restarting the runner. Removing the file, broadening its
   permissions, or writing invalid content refuses `spawn`/`restart`/`switch`/`reset`
   without stopping the existing wrapper and fails subsequent turns as
   `antigravity_auth_required`. Note that an invalid key accepted syntactically
   at startup reports the upstream HTTP error, such as 400 or 401, in a message
   chunk during conversation turns while completing with `end_turn`.
5. **Switching auth methods**: because `gemini-api-key` only offers Gemini
   models (unlike Cloud / personal modes), run `session_reset` (`new`) or
   select a compatible Gemini model / `account default` before resuming agents
   across auth modes (`claude-*` or non-Gemini slugs fail `set_config_option`
   with `-32602`).
6. **Terms and data handling conditions**:
   - **Paid vs. Unpaid Services**: under the Gemini API Additional Terms, free-tier
     (`Unpaid Services`) prompts and responses may be reviewed by humans and used
     to improve Google products. Use a **Paid Services** key (Cloud Project
     with an active Cloud Billing account) for sensitive, confidential, or
     personal data.
   - **EEA / Switzerland / United Kingdom**: API clients made available to users
     in the European Economic Area, Switzerland, or the United Kingdom may use
     **Paid Services only**.
   - **Permitted harness / approvals**: Antigravity's terms allow running the
     unmodified harness over ACP, without mentioning API keys
     ([excerpts](../evidence/antigravity/gemini-api-key.md#terms-and-faq-excerpts)).
     Permission prompts remain governed by `agy`'s native mode (`kaoiro` does not
     override native confirmation behavior, see [Antigravity tools and permissions](../reference/engines/antigravity-tools-permissions.md)).

### Antigravity presence check and version reporting

When the `antigravity` capability is selected during `kaoiro-runner-setup.sh`
(`runner/src/setup.ts`), the wizard presence-checks the `agy` executable
on `PATH` (`runner/src/setup.ts:205-220`). If `agy` is not found, the wizard throws
`ConfigError` with an install hint and fails closed rather than writing an
unverified configuration. At runner startup,
the runner probes `agy --version` (`runner/src/antigravity-version.ts`,
`runner/src/runner-cli.ts`). At startup, if resolved, it writes
`runner: antigravity agy version <version>` to stderr and advertises the version
in the `RunnerRegister` payload under `antigravity_cli_version`
(`runner/src/config.ts`) for server and dashboard visibility
(issue #410). This startup version probe is for operator reporting and observability
only. An unavailable CLI version is omitted from the host registration.
To refresh the version and catalog after an upstream update, follow the
[host restart procedure](../reference/configuration/runner.md#applying-host-configuration).
When the version changes, measure again the `agy` behaviour the relay
assumes ([vendor premises](../reference/engines/antigravity-tools-permissions.md#vendor-premises)).

Do not register an MCP server named `kaoiro` in the runner user's own `agy`
settings (`~/.gemini/config/mcp_config.json`), not even a disabled one: each
Antigravity input checks them and fails with `antigravity_mcp_name_taken`
while one is there. A system line `antigravity: could not check agy's own
MCP settings` means the file could not be read or has an unexpected shape;
the input still runs, so fix the file
([known limitations](../reference/engines/antigravity-tools-permissions.md#known-limitations)).

### Antigravity session index

The runner reads Antigravity session metadata from
`~/.gemini/antigravity-cli/conversation_summaries.db` (`runner/src/sessions.ts`).
If the session picker is empty after an `agy` update, check the runner journal
for an Antigravity schema warning (`runner: antigravity session index unavailable: schema_mismatch ...`).
The runner expects `PRAGMA user_version = 3` and requires the table
`conversation_summaries` to contain columns `conversation_id`, `title`,
`last_modified_time`, `workspace_uris`, and `nesting_depth`. If `user_version`
differs or any required column is missing, schema validation fails closed
(`runner/src/sessions.ts`), disabling Antigravity session listing and
resume validation. The first SQLite use in each runner process may also emit
Node's `ExperimentalWarning` to the journal; this is harmless log noise.
Mixed UTC offsets produce a warning that picker order may be wrong and call for
a fresh bounded timestamp measurement.

Handling of configuration errors can also be checked with the same procedure (both exit 78):

```sh
KAOIRO_RUNNER_DIR=$(mktemp -d) sh runner/deploy/kaoiro-runner-launch.sh
KAOIRO_RUNNER_DIR="$tmp" KAOIRO_NODE=/nonexistent sh \
  runner/deploy/kaoiro-runner-launch.sh
```

### When using nvm / fnm / asdf

Because systemd user units and launchd agents start with a minimal PATH,
`node` is not found. Write the absolute path in `runner.env`:

```sh
KAOIRO_NODE=/home/you/.nvm/versions/node/v22.20.0/bin/node
```

To make version-managed commands available in agent tool shells, also set
`PATH` in the same `runner.env`. The launch shim sources this file with
`set -a` before starting Node, so the runner and newly spawned wrappers inherit
the value. The runner's own credential is the exception: wrappers do not
inherit `KAOIRO_RUNNER_TOKEN` (see
[Runner credential and child processes](../reference/configuration/runner.md#runner-credential-and-child-processes)).
For an asdf installation, adapt this example to the host:

```sh
PATH="$HOME/.asdf/shims:$HOME/.asdf/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
```

The file is sourced by `/bin/sh`, so `$HOME` expands here. Keep the standard
system directories and the directory containing the `asdf` executable; asdf
shims invoke `asdf` by name. Adding only the shims directory can leave the
commands unusable. The Linux systemd path has been observed; launchd uses the
same launch shim, but this PATH procedure has not been verified on a macOS host.

Before changing the live file, use the temporary `KAOIRO_RUNNER_DIR` and
`KAOIRO_RUNNER_ENV` procedure under [Verification](#verification) to compare
the launch shim's `--version` behavior with and without the `PATH` line under
a minimal inherited PATH. Check that `node`, `gh --version`, `pnpm --version`,
and `asdf --version` actually run after sourcing the temporary file; finding
`pnpm` with `command -v` alone does not prove it can find Node. Do not point
the dry run at the production server or reuse its `host_id`.

The operator must update the real `runner.env` and restart the service for the
new PATH to reach wrappers. A runner restart stops active agents; schedule it
accordingly. Restart with `systemctl --user restart kaoiro-runner` on Linux, or
`launchctl kickstart -k gui/"$(id -u)"/com.kaoiro.runner` on macOS. No systemd
daemon reload is needed for an env-file edit. To roll back, remove or comment
out the `PATH=` line in `runner.env` and restart the service again.

On Linux, verify only the new runner process's PATH, without printing other
environment variables:

```sh
runner_pid=$(systemctl --user show --property=MainPID --value kaoiro-runner)
tr '\0' '\n' < "/proc/$runner_pid/environ" | grep '^PATH='
```

Then ask each newly spawned Antigravity, Claude Code, Codex, and Grok agent to run
`gh --version`, `pnpm --version`, and `asdf --version` in its tool shell. For
Codex, also check a non-login shell (`login:false`). The real `runner.env`
contains a token: do not dump the file. If checking its assignment, read only
its `PATH=` line with
`grep '^PATH=' "${XDG_CONFIG_HOME:-$HOME/.config}/kaoiro/runner.env"`.

## Creating distribution tarballs

Engine acquisition and its failure handling are described in
[Runner update and rollback](runner-update-and-rollback.md#engine-acquisition).
The acquisition path is verified on Linux x64 with glibc. Artifacts for macOS
arm64 and musl are produced but have not been verified.

The archive ships the runner and wrappers as `dist/kaoiro.mjs`, native
image libraries, metadata, deploy tools and `THIRD-PARTY-NOTICES.txt`, which
carries the licence texts of the third-party code (see
[THIRD-PARTY-LICENSES.md](../../THIRD-PARTY-LICENSES.md#notices-shipped-with-the-release)).
The target host needs Node,
and bootstrap or update fetches configured Claude and Codex pins into
the engine store. Build and package-manager dependencies stay on the
build host. See [ADR-0018](../adr/0018-runner-distribution.md).

The host that builds the tarball needs the full toolchain (Node and pnpm):
workspace resolution happens at build time, not on the target host.

**Run at the repository root** (the script resolves the root from its own
location and `cd`s there).

```sh
./scripts/build-runner-tarball.sh --require-tagged     # Production, this host
./scripts/build-runner-tarball.sh --require-tagged --target linux-x64
./scripts/build-runner-tarball.sh --require-tagged --target darwin-arm64
./scripts/build-runner-tarball.sh --require-tagged --out /path/to/dir   # Change output destination
```

Production builders require the exact HEAD landing pair or schema-2 release
tag before staging or downtime. The builder freezes one identity JSON and passes it
to every component. Omitting `--require-tagged` is for explicit development
artifacts; production activation refuses `untagged` unless `--allow-dirty` is
explicitly used for development. See
[Build identity and release tags](build-identity-and-release-tags.md).

Bootstrap and switch silently ignore any legacy `release-authority.json`
descriptor. Ordinary artifact, identity and native-state
checks still apply; see [legacy descriptor handling](build-identity-and-release-tags.md#deployment-completion-and-legacy-descriptors).

Distribution builds accept `--target darwin-arm64` or `--target linux-x64`.
The default selects the host only on those two platforms.

For a Linux arm64 container image, run
`./scripts/build-runner-tarball.sh --image-linux-arm64` even on arm64 Linux.
The option also accepts `--require-tagged` and `--out`. Combining it with
`--target`, using `--target linux-arm64`, or relying on the default on
arm64 Linux exits 64. Use a fresh install root with
[matching tools](../reference/deployment/runner-artifacts.md#bundle-targets).
This archive is for image builds only. Releases still publish two targets.

The output destination defaults to
`dist-tarball/kaoiro-runner-<rev>-<os>-<arch>.tar.gz` (gitignored). When a
relative path is passed to `--out`, it is resolved **relative to the repository
root**.

Cross-generation is performed by injecting pnpm's `supportedArchitectures` into
`pnpm-workspace.yaml` only during the build, restoring it on exit (including on
interruption). Because this injection modifies tracked files, **two builds
cannot run concurrently**. Exclusive lock is enforced via `.tarball-build.lock`,
exiting with 75 if it cannot be acquired, so **run builds sequentially**
(if a lock remains after abnormal termination, delete the
directory).

Linux archives include both glibc and musl image libraries. Native runtime
verification remains open for Linux arm64, Linux musl and macOS arm64.

### Installation on the target host

For Linux x64 and Darwin arm64, the [release](https://github.com/sakuraiyuta/kaoiro/releases)
publishes `kaoiro-runner-<tag>-<target>.tar.gz` and its `.sha256`
sidecar. Download both from the same tag and check the archive against the
sidecar before extracting it. The extracted directory uses the commit
revision, while the downloaded archive name uses the tag. Run the
bootstrap inside that directory with the downloaded archive as its argument.
The example below uses the revision-named archive from a local build.

The target host needs Node.js 22 or later and registry access for missing
managed pins. When the setup wizard asks for `host_id` and `server_url`, pair
`server_url` with the `<host_id>:<token>` entry issued by the server's `.env`
wizard. Use `wss://...` through nginx or `ws://<PHX_HOST>:<PORT>/runner` for
a direct-VPN deployment
([network and login runbook](network-and-login.md#15-direct-vpn-deployment-no-nginx-plain-http-2026-07-26)).

```sh
tar xzf kaoiro-runner-<rev>-linux-x64.tar.gz
cd kaoiro-runner-<rev>-linux-x64
./deploy/kaoiro-runner-bootstrap.sh ../kaoiro-runner-<rev>-linux-x64.tar.gz
```

For later invocations, use the scripts under `<install-root>/current/deploy/`.

When placing manually without using the wizard, copy `runner.config.example.json`
/ `deploy/runner.env.example` to the configuration directory listed in the
"Setup wizard" section of runner/README.md and edit them (`chmod 600` for
`runner.env`).

When running as a service, place the unit / plist from the "Running as a
service" section above (set `@@DEPLOY_DIR@@` to `<install-root>/current/deploy`;
`kaoiro-runner-bootstrap.sh` already does this). **The shims inside the distribution can be used
as-is without modification**.

## See Also

- [Multi-host deployment architecture](../architecture/deployment.md).
- [runner/README.md](../../runner/README.md).
- [Runner update and rollback](runner-update-and-rollback.md).
- [Runner artifacts](../reference/deployment/runner-artifacts.md).
- [Runner configuration](../reference/configuration/runner.md).
- [High-risk change release](high-risk-change-release.md).
