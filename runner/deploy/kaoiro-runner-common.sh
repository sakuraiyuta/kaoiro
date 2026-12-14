#!/bin/sh
# Shared helpers for the release-based deployment scripts (issue #219):
# kaoiro-runner-install.sh, kaoiro-runner-switch.sh, kaoiro-runner-update.sh,
# kaoiro-runner-bootstrap.sh, kaoiro-runner-unit.sh and
# kaoiro-runner-launch.sh source this file. Never executed directly.
#
# kaoiro-runner-launch.sh sources it too (issue #316), unlike the other
# callers, on every service start — so a missing common.sh must not turn
# into a startup failure that is harder to read than the artifact check it
# was supposed to perform. The shim checks for this file's existence itself,
# with its own die_config (exit 78), before sourcing it; see the shim for why.
#
# Callers set `prog` before sourcing so diagnostics name the script the
# operator actually ran.
: "${prog:=kaoiro-runner}"

kaoiro_die() {
  printf '%s: %s\n' "$prog" "$1" >&2
  exit "${2:-1}"
}

# Install root: holds releases/<id>/, plus the `current` and `previous`
# symlinks (issue #219). Distinct from the CONFIG dir resolved by
# kaoiro-runner-launch.sh / setup.ts's resolveConfigDir(), because a release
# is machine-generated multi-GB state, not operator-edited configuration.
#
# On macOS the two resolve to the SAME directory: Application Support is the
# platform's only per-user location for both, and Apple has no XDG-style data
# / config split. The entry names do not collide (releases/, current,
# previous vs runner.config.json, runner.env).
#
# `${KAOIRO_UNAME:-$(uname -s)}` (issue #314 round-3 nit) — the same seam
# kaoiro_config_dir below already uses, and kaoiro-runner-bootstrap.sh uses
# for its own `os` decision, so all three read one OS opinion. A bare
# `uname -s` here would have let a test (or a host) force one OS via
# KAOIRO_UNAME while this function still asked the real kernel, so
# bootstrap.sh's `os`-driven branch (systemd vs launchd) and its DEFAULT
# install root could disagree about which OS this run is for.
kaoiro_install_root() {
  if [ -n "${KAOIRO_RUNNER_INSTALL_DIR:-}" ]; then
    printf '%s\n' "$KAOIRO_RUNNER_INSTALL_DIR"
    return 0
  fi
  [ -n "${HOME:-}" ] ||
    kaoiro_die "HOME is unset; pass --install-dir or set KAOIRO_RUNNER_INSTALL_DIR"
  if [ "${KAOIRO_UNAME:-$(uname -s)}" = "Darwin" ]; then
    printf '%s\n' "$HOME/Library/Application Support/kaoiro"
  else
    printf '%s\n' "${XDG_DATA_HOME:-$HOME/.local/share}/kaoiro"
  fi
}

# The CONFIG dir (runner.config.json, runner.env) — this mirrors the SAME
# rule implemented TWICE (issue #314 added this one for the bootstrap
# script; runner/src/setup.ts's resolveConfigDir() is the other — the
# wizard, the actual authority the config is written through). KEEP BOTH IN
# SYNC. kaoiro-runner-launch.sh (issue #316) sources this function directly
# instead of carrying its own copy, so it is a caller, not a third
# implementation. This one is pinned against resolveConfigDir directly in
# releaseBootstrap.test.ts (same env/platform in, same path out via a
# `KAOIRO_UNAME`-forced Darwin/Linux/XDG matrix, not assumed to match by
# construction).
#
# `${KAOIRO_UNAME:-$(uname -s)}` — the SAME seam kaoiro-runner-bootstrap.sh
# uses for its own `os` decision, and for the same reason: the two must
# read one OS opinion, not two, or a test (or a host) forcing one via
# KAOIRO_UNAME while this function still asked the real kernel could pick
# systemd's launchd counterpart's config path while running the OTHER
# branch's service logic. Do not call bare `uname -s` here again.
kaoiro_config_dir() {
  if [ -n "${KAOIRO_RUNNER_DIR:-}" ]; then
    printf '%s\n' "$KAOIRO_RUNNER_DIR"
    return 0
  fi
  [ -n "${HOME:-}" ] || kaoiro_die "HOME is unset; set KAOIRO_RUNNER_DIR"
  if [ "${KAOIRO_UNAME:-$(uname -s)}" = "Darwin" ]; then
    printf '%s\n' "$HOME/Library/Application Support/kaoiro"
  else
    printf '%s\n' "${XDG_CONFIG_HOME:-$HOME/.config}/kaoiro"
  fi
}

# mkdir is atomic, so it doubles as the lock — the same mechanism
# scripts/build-runner-tarball.sh already uses. A SIGKILLed run leaves the
# dir behind and the next run says so rather than silently proceeding.
kaoiro_lock_acquire() {
  mkdir -m 700 "$1" 2>/dev/null && return 0
  printf '%s: another run holds %s\n' "$prog" "$1" >&2
  printf '%s: inspect that worker before removing a stale lock dir\n' "$prog" >&2
  printf '%s: see: docs/operations/runner-update-and-rollback.md#stale-operation-locks\n' "$prog" >&2
  exit 75 # EX_TEMPFAIL
}

kaoiro_lock_release() {
  rmdir "$1" 2>/dev/null || true
}

# systemd user units and launchd agents start with a minimal PATH, so a
# version-managed node (nvm / fnm / asdf) has to be pinned via KAOIRO_NODE —
# same contract as kaoiro-runner-launch.sh.
kaoiro_node() {
  node_bin="${KAOIRO_NODE:-node}"
  command -v "$node_bin" >/dev/null 2>&1 ||
    kaoiro_die "node not found: $node_bin (set KAOIRO_NODE)" 78
  printf '%s\n' "$node_bin"
}

# A value beginning with `-` can be parsed as an OPTION by whatever command it
# reaches next (tar, systemctl, systemd-run) — no shell metacharacter needed,
# and quoting does not help because quoting only closes the shell layer.
# Rejecting it at the boundary is cheaper than auditing every downstream
# parser for a `--` escape we remembered to pass.
kaoiro_reject_option_like() {
  case "$2" in
    -*) kaoiro_die "$1 must not begin with '-': $2" 64 ;;
  esac
}

# sed's REPLACEMENT text treats a literal `&` as "the whole match" and `\`
# as an escape leader, so a path carrying either would splice the
# placeholder itself back into the rendered file. `|` is the renders' own
# delimiter. Escaping all three keeps the path literal.
kaoiro_sed_escape_replacement() {
  printf '%s' "$1" | sed -e 's/[\\&|]/\\&/g'
}

# Renders the systemd user unit template $2 for install root $1 on stdout.
# The bootstrap and kaoiro-runner-unit.sh share this one implementation
# because the unit tool recognises a unit it may replace by comparing it
# byte for byte with renders; two copies could drift and make every
# installed unit look hand-edited. A newline in the root cannot be escaped
# for sed (its replacement text is line-based), so it returns 1 instead.
kaoiro_render_systemd_unit() {
  case $1 in
    *'
'*)
      printf '%s: install root must not contain a newline: %s\n' "$prog" "$1" >&2
      return 1
      ;;
  esac
  sed "s|@@DEPLOY_DIR@@|$(kaoiro_sed_escape_replacement "$1/current/deploy")|" "$2"
}

# A release id is used as a PATH COMPONENT, so it is validated before it ever
# reaches the filesystem: it comes from a VERSION file inside an archive, and
# an id such as `../../etc` would otherwise escape the install root. The
# domain is exactly what scripts/build-identity.mjs's formatIdentityString
# emits from a validated build-info.json (ADR-0053) — a 40-hex SHA or the
# literal `unknown`, optionally `-dirty`.
#
# THE `case` GLOB IS THE GUARD; the grep only pins the shape. grep's `^` and
# `$` anchor to LINE boundaries and `-q` succeeds when ANY line matches, so
# grep alone validates a MULTI-LINE value as long as one of its lines is
# well-formed. Measured 2026-08-16 against the real script: a VERSION file
# holding `../../pwned-marker\n<40 hex>` passed, and install wrote the
# release tree two directories ABOVE the install root, exit 0 — an
# arbitrary-path write driven by tarball content. `$(cat FILE)` strips only
# TRAILING newlines, so embedded ones survive into the id, and a newline is
# not a path separator, so it does not interrupt traversal either.
#
# The glob rejects every byte outside the id alphabet — which covers the
# newline, and the `/` and `.` a traversal needs — so by the time grep runs
# there is exactly one line for its anchors to bind to.
kaoiro_valid_release_id() {
  # Strip the optional suffix FIRST so the alphabet check can be exact. A
  # single glob over the whole id would have to admit d/i/r/t/y for
  # `-dirty`'s sake, which is most of what it is meant to exclude.
  _rid=${1%-dirty}
  case $_rid in
    unknown) return 0 ;;
    '' | *[!0-9a-f]*) return 1 ;;
  esac
  printf '%s' "$_rid" | LC_ALL=C grep -qE '^[0-9a-f]{40}$'
}

# An id that identifies its CONTENT: a clean 40-hex SHA and nothing else.
#
# `unknown` names no commit, and `-dirty` says the working tree carried
# changes the SHA does not describe — two dirty builds of one commit share an
# id while differing in content (ADR-0053: revision plus dirty is the
# identity, and dirty means "this SHA does not tell you what is here").
# Activating either would make `current` a name that does not determine what
# runs, which is the exact failure this release layout exists to remove, so
# production activation is restricted to this domain and anything else needs
# an explicit --allow-dirty.
kaoiro_clean_release_id() {
  # Same two-stage check, and for the same reason, as
  # kaoiro_valid_release_id: the glob is what makes the value single-line,
  # the grep only pins its shape. Not merely defence in depth — this
  # decides whether an id may become `current`, and callers reach it by
  # more than one route.
  case $1 in
    '' | *[!0-9a-f]*) return 1 ;;
  esac
  printf '%s' "$1" | LC_ALL=C grep -qE '^[0-9a-f]{40}$'
}

# The updater pins this tool directory before current changes. Machine
# revisions remain full length even when the operator label is abbreviated.
# shellcheck disable=SC2154 # deploy_dir is assigned by the sourcing script.
kaoiro_preflight_build_format() (
  _format_root=$1
  _format_conf_dir=$(kaoiro_config_dir) || exit 78
  _format_env_file=${KAOIRO_RUNNER_ENV:-$_format_conf_dir/runner.env}
  if [ -f "$_format_env_file" ]; then
    sh -n "$_format_env_file" 2>/dev/null || exit 78
    set -a
    # shellcheck source=/dev/null
    . "$_format_env_file"
    set +a
  fi
  "$(kaoiro_node)" "$deploy_dir/preflight-build-format.mjs" "$_format_root" \
    "${KAOIRO_RUNNER_CONFIG:-$_format_conf_dir/runner.config.json}" "${2:-no}"
)

kaoiro_identity_attests_revision() {
  "$(kaoiro_node)" "$deploy_dir/attest-build-info.mjs" --json "$1" "$2" "${3:-no}"
}

kaoiro_read_machine_identity() {
  _identity_root=$1
  _identity_expected=$2
  _identity_allow=${3:-no}
  _identity_json=$("$_identity_root/deploy/kaoiro-runner-launch.sh" --version --json 2>/dev/null) || _identity_json=
  case $_identity_json in
    \{*)
      kaoiro_identity_attests_revision "$_identity_json" "$_identity_expected" "$_identity_allow" || return 1
      printf '%s\n' "$_identity_json"
      ;;
    *)
      "$(kaoiro_node)" "$deploy_dir/attest-build-info.mjs" --legacy-file "$_identity_root" "$_identity_expected" "$_identity_allow"
      ;;
  esac
}

# Removes leftover staging dirs from a run that died before its EXIT trap
# (SIGKILL, power loss). Without this they accumulate silently — up to
# ~1.2 GB each, named after a dead pid, and nothing else ever revisits them.
#
# `$2` IS THE PREFIX OF THE DIRS THE CALLER ITSELF CREATES, and a caller must
# never pass another script's. What licenses the deletion is "no other run of
# THIS script can be in flight", and that comes from the caller's own lock —
# which says nothing about anyone else's. install and update hold DIFFERENT
# locks, and update INVOKES install, so a glob wide enough to span both had
# the nested install delete the update's live build dir, tarball and all:
# every `--from-repo` update failed with `tar: Cannot open`, exit 2
# (reproduced 2026-08-16). Narrowing each caller to its own prefix is what
# makes the exclusivity premise true again.
#
# Call it BEFORE creating this run's own staging dir, or it deletes that too.
# `.staging.` also stays distinct from `.lock.` so the glob cannot catch the
# lock the caller is currently holding.
kaoiro_gc_staging() {
  _root=$1
  _prefix=$2
  for _stale in "$_root/$_prefix".*; do
    [ -e "$_stale" ] || continue
    printf '%s: removing abandoned staging dir %s\n' "$prog" "$_stale" >&2
    rm -rf "$_stale"
  done
}

# Full verification of a release tree, delegated to verify-release.mjs (see
# that file for what it checks and why the checks live in one place).
#
# Install-time and activation-time verification is the STRICT mode: a
# manifest is required and every entry's sha256 is compared. Neither caller
# is latency-sensitive, and both decide whether a tree may become `current` —
# the point at which a defect stops being recoverable cheaply. The service
# start path deliberately runs the same verifier in existence-only mode
# instead; see kaoiro-runner-launch.sh.
# Sets KAOIRO_VERIFIED_IDENTITY to the identity the tree proved it has —
# taken from the verifier's stdout, not from a second read of VERSION. The
# caller naming a directory after an id it read separately is exactly how the
# directory name and the tree's own build-info came to disagree.
# shellcheck disable=SC2034,SC2154 # KAOIRO_VERIFIED_IDENTITY is read by the
# sourcing script, and `deploy_dir` is assigned by it before this file is
# sourced — neither crosses shellcheck's single-file view.
kaoiro_verify_release_tree() {
  _tree=$1
  # ALWAYS our own copy of the verifier, never "$_tree/deploy/". install runs
  # this against a tree that was just unpacked from an archive, and an
  # archive that supplies the program judging it certifies itself.
  # --experimental-vm-modules IS LOAD-BEARING, NOT TIDINESS. The strict mode
  # re-derives the expected file set with V8's own parser
  # (vm.SourceTextModule), which node exposes only behind that flag — without
  # it the constructor is `undefined` and the verifier refuses to run rather
  # than skipping the re-derivation (measured on node v24.3.0; the runner
  # requires node >= 22, where the flag has the same meaning). THIS IS THE
  # ONLY CALLER THAT NEEDS IT: kaoiro-runner-launch.sh verifies existence
  # only, without --require-manifest, and never reaches that code.
  # --disable-warning silences just the "VM Modules is an experimental
  # feature" banner, which would otherwise print on every install and read
  # like the VERIFICATION is experimental.
  KAOIRO_VERIFIED_IDENTITY=$(
    "$(kaoiro_node)" \
      --experimental-vm-modules --disable-warning=ExperimentalWarning \
      "$deploy_dir/verify-release.mjs" \
      "$_tree" --require-manifest --hash ${2:+--expect-version "$2"}
  ) || kaoiro_die "release tree failed verification: $_tree" 70
  [ -x "$_tree/deploy/kaoiro-runner-launch.sh" ] ||
    kaoiro_die "release tree is incomplete: deploy/kaoiro-runner-launch.sh missing or not executable in $_tree" 70
}

# Replaces the symlink at $1 with one pointing at $2, atomically.
#
# `mv` cannot do this portably. Plain `mv link dest` FOLLOWS dest when dest is
# a symlink to a directory and moves the new link INSIDE the old release —
# measured on GNU coreutils 9.4: `current` still pointed at the old release
# and a stray `.tmp` link was left inside it, silently. GNU's `mv -T` is
# correct but is not in BSD / macOS mv. rename(2) has the required semantics
# on every platform, and node is already a hard prerequisite of the runner,
# so the swap goes through node.
#
# Paths are passed as argv, never interpolated into the -e source, so a path
# containing quotes or backslashes cannot alter the program.
kaoiro_symlink_swap() {
  # shellcheck disable=SC2016 # `${link}` below is a JS template literal, and
  # keeping the program out of the shell's expansion is the whole point.
  "$(kaoiro_node)" -e '
const fs = require("node:fs");
const [link, target] = process.argv.slice(1);
const tmp = `${link}.tmp.${process.pid}`;
fs.symlinkSync(target, tmp);
try {
  fs.renameSync(tmp, link);
} catch (err) {
  fs.unlinkSync(tmp);
  throw err;
}
' "$1" "$2"
}

kaoiro_codex_state() {
  "$(kaoiro_node)" --experimental-vm-modules --disable-warning=ExperimentalWarning \
    "$deploy_dir/kaoiro-runner-codex-state.mjs" "$@"
}
