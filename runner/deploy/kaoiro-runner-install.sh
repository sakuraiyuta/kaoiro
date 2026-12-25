#!/bin/sh
# Installs a runner tarball as an immutable release (issue #219, ADR-0018).
#
#   kaoiro-runner-install.sh <tarball> [--install-dir <dir>] [--allow-dirty]
#
#   --install-dir  install root (default: $KAOIRO_RUNNER_INSTALL_DIR, else the
#                  per-OS data dir — see kaoiro-runner-common.sh)
#   --allow-dirty  permit re-installing over a `-dirty` / `unknown` release,
#                  whose id does not identify its content. Development only
#
# AN INSTALLED CLEAN RELEASE IS NEVER REPLACED — there is no flag for it. A
# clean 40-hex id is content-addressed (ADR-0053), so re-installing it can
# only produce the same bytes, and refusing outright is what makes
# releases/<clean-id>/ genuinely immutable rather than immutable by
# convention. A release believed to be corrupt is removed by hand, which
# leaves a trace; a silent overwrite does not.
#
# THIS SCRIPT NEVER TOUCHES A LIVE RELEASE. It writes into a staging dir and
# into releases/<id>/ only, and never moves `current`. That is what
# makes it safe to run while the runner service is up: the running process
# resolved its module paths through realpath at startup, so nothing it will
# ever load lives outside the release it was started from (measured
# 2026-08-16 — a lazy require.resolve after a `current` swap still resolved
# inside the original release).
#
# The corollary is why --allow-dirty still refuses to overwrite the release
# `current` or `previous` points at: the runner resolves the codex wrapper
# lazily, on the first codex spawn, so replacing the files under a running
# release breaks a spawn that has not happened yet.
#
# THAT CHECK IS A SNAPSHOT, AND ITS SCOPE IS WORTH STATING PLAINLY.
# `.lock.install` excludes other installs. Dirty replacement also holds
# `.lock.update` to exclude updates. The check below
# and the `rm -rf` that follows it are additionally guarded by `.lock.links`
# (issue #243) — the SAME lock kaoiro-runner-switch.sh takes around its own
# current/previous swap, and kaoiro-runner-update.sh around its own prune.
# Held only for that narrow window, not this whole script: a switch can
# still run before or after an install, just never with its current/previous
# read interleaved with this check-then-delete. The window still needs
# --allow-dirty plus a concurrent operator action to reach at all, i.e. a
# development host (issue #219 review round 3, ARCH; closed in #243).
#
# Prints the installed release id on stdout; everything else goes to stderr,
# so a caller can use `id=$(kaoiro-runner-install.sh ...)`.
#
# Exit 78 (EX_CONFIG) marks a misconfiguration, 70 (EX_SOFTWARE) a broken
# archive or unreadable/malformed protected link, 75 a lock failure, 130 and 143
# an INT or TERM. Replacing a dirty release ignores both and finishes.
set -eu

prog=kaoiro-runner-install
unset CDPATH
deploy_dir=$(cd -- "$(dirname -- "$0")" && pwd)
# shellcheck source-path=SCRIPTDIR
# shellcheck source=kaoiro-runner-common.sh
. "$deploy_dir/kaoiro-runner-common.sh"

tarball=
root=
allow_dirty=no
expected_version=
update_lock_held=no

while [ $# -gt 0 ]; do
  case "$1" in
    --install-dir)
      [ $# -ge 2 ] || kaoiro_die "--install-dir needs a value" 64
      kaoiro_reject_option_like --install-dir "$2"
      root=$2
      shift 2
      ;;
    --allow-dirty)
      allow_dirty=yes
      shift
      ;;
    --update-lock-held)
      update_lock_held=yes
      shift
      ;;
    --expect-version)
      if [ $# -lt 2 ] || [ -z "$2" ] || [ -n "$expected_version" ]; then
        kaoiro_die "--expect-version needs one version" 64
      fi
      kaoiro_reject_option_like "$1" "$2"
      expected_version=$2
      shift 2
      ;;
    -h | --help)
      awk 'NR > 1 && /^set -/ { exit } NR > 1' "$0"
      exit 0
      ;;
    -*)
      kaoiro_die "unknown option: $1" 64
      ;;
    *)
      [ -z "$tarball" ] || kaoiro_die "more than one tarball given" 64
      tarball=$1
      shift
      ;;
  esac
done

[ -n "$tarball" ] || kaoiro_die "usage: $prog <tarball> [--install-dir <dir>] [--allow-dirty]" 64
[ -f "$tarball" ] || kaoiro_die "tarball not found: $tarball" 78
[ -n "$root" ] || root=$(kaoiro_install_root)
[ "$update_lock_held" = no ] || [ -d "$root/.lock.update" ] ||
  kaoiro_die "internal update lock is not held" 64

command -v tar >/dev/null 2>&1 || kaoiro_die "tar not found in PATH" 78

mkdir -p "$root/releases"

lock="$root/.lock.install"
# No signal may end the run between taking the lock and the EXIT trap.
trap '' INT TERM
kaoiro_lock_acquire "$lock"

# Shared with kaoiro-runner-switch.sh and kaoiro-runner-update.sh (issue
# #243) — the current/previous read-then-delete a few lines below is the
# only place this script needs it, so links_held tracks whether THIS run
# actually acquired it and cleanup() releases it only then. Unconditionally
# releasing a lock this script never took would delete another run's live
# lock dir out from under it.
links_lock="$root/.lock.links"
links_held=no
update_lock="$root/.lock.update"
update_owned=no

# The staging dir sits INSIDE the install root so the final `mv` is a rename
# within one filesystem, which is what makes it atomic. A staging dir under
# /tmp would silently degrade to a copy across a mount boundary, and a
# half-copied tree would become visible as a release.
staging="$root/.staging.install.$$"

cleanup() {
  # Finish cleanup even if another termination signal arrives.
  trap '' INT TERM
  rm -rf "$staging"
  [ "$links_held" = no ] || kaoiro_lock_release "$links_lock"
  [ "$update_owned" = no ] || kaoiro_lock_release "$update_lock"
  kaoiro_lock_release "$lock"
}
# Exit on signals so EXIT cleanup cannot run twice while the script continues.
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Under the lock, and before this run makes its own. ONLY this script's own
# prefix: an update in progress keeps its build dir under the same root and
# holds a different lock, so it is not ours to judge abandoned.
kaoiro_gc_staging "$root" ".staging.install"

rm -rf "$staging"
mkdir "$staging"

printf '%s: extracting %s\n' "$prog" "$tarball" >&2
tar xzf "$tarball" -C "$staging"

# The archive carries exactly one top-level directory
# (kaoiro-runner-<id>-<os>-<arch>). Discover it rather than reconstructing
# the name: the id and target are the archive's business, not this script's.
tree=
for entry in "$staging"/*; do
  [ -e "$entry" ] || kaoiro_die "archive is empty: $tarball" 70
  [ -z "$tree" ] || kaoiro_die "archive has more than one top-level entry: $tarball" 70
  tree=$entry
done
# -L BEFORE -d: `[ -d ]` follows symlinks, so an archive whose only
# top-level entry is a link to a directory elsewhere passed this check and
# was then `mv`d into place — making releases/<id> itself a link out of the
# install root, at exit 0 (reproduced 2026-08-16).
[ ! -L "$tree" ] ||
  kaoiro_die "archive's top-level entry is a symlink, not a directory: $tarball" 70
[ -d "$tree" ] || kaoiro_die "archive's top-level entry is not a directory: $tarball" 70

# Sets KAOIRO_VERIFIED_IDENTITY, having already proved VERSION and
# dist/build-info.json agree. Taking the id from anywhere else — a second
# `cat VERSION`, or the archive's filename — is what let a tarball name its
# directory after one build while carrying another.
kaoiro_verify_release_tree "$tree" "$expected_version"
id=$KAOIRO_VERIFIED_IDENTITY
kaoiro_valid_release_id "$id" ||
  kaoiro_die "release carries an unusable identity: $id" 70

target="$root/releases/$id"

if [ -e "$target" ]; then
  if kaoiro_clean_release_id "$id"; then
    # Content-addressed (ADR-0053): same commit, clean tree, same build. The
    # installed one IS the requested one, so this is a no-op — which is also
    # what keeps a retried update idempotent. There is deliberately no flag
    # to replace it; see the header.
    #
    # BUT VERIFY WHAT IS ALREADY THERE FIRST. Skipping straight to exit 0
    # meant the one path that touches an EXISTING release never looked at
    # it: a release whose dist/cli.js had been deleted was reported as
    # "already installed" and left broken, and the update that followed
    # went on to activate it (reproduced 2026-08-16).
    kaoiro_verify_release_tree "$target" "$expected_version"
    if [ "$KAOIRO_VERIFIED_IDENTITY" != "$id" ]; then
      # Same directory name, different build inside. Replacing it silently
      # would destroy whatever the running host may still be using, and
      # keeping it would activate a build nobody asked for. Neither is ours
      # to choose.
      kaoiro_die "release $id is already installed but carries identity $KAOIRO_VERIFIED_IDENTITY — refusing to guess; remove it by hand after checking what uses it" 70
    fi
    printf '%s: release %s is already installed and verified, keeping it\n' "$prog" "$id" >&2
    printf '%s\n' "$id"
    exit 0
  fi

  # `-dirty` / `unknown`: the id does NOT identify the content, so the
  # installed tree and this archive can differ while sharing a name. Keeping
  # the old one silently, or replacing it silently, are both the "you are not
  # running what you think you are running" failure this issue exists to
  # close. Say so and require the operator to choose.
  [ "$allow_dirty" = yes ] ||
    kaoiro_die "release $id is already installed and its id does not identify its content — pass --allow-dirty to replace it (development only)" 78

  # From here to the end the replacement finishes: a signal after the delete
  # would leave no release, and one next to a lock step a wrong record of it.
  trap '' INT TERM
  if [ "$update_lock_held" = no ]; then
    kaoiro_lock_acquire "$update_lock"
    update_owned=yes
  fi

  # Even then, refuse while the release is reachable as `current` or
  # `previous`: the runner resolves the codex wrapper lazily, so replacing
  # the files under a running release breaks a spawn that has not happened
  # yet, and replacing the rollback target destroys the only way back.
  #
  # .lock.links (issue #243) held from here through the `rm -rf` below: this
  # check is a snapshot of current/previous, and without the lock a switch
  # landing between the snapshot and the delete could activate the very
  # release this run is about to remove. Nothing else this script does needs
  # the lock, so it is released again immediately after.
  kaoiro_lock_acquire "$links_lock"
  links_held=yes
  for link in current previous; do
    [ -L "$root/$link" ] || [ -e "$root/$link" ] || continue
    # Keep the readlink record intact. Command substitution would silently
    # strip trailing newlines from a malformed target.
    record=$(mktemp "$staging/.link.XXXXXXXX") ||
      kaoiro_die "cannot stage $link check" 70
    readlink "$root/$link" >"$record" ||
      kaoiro_die "cannot read $link before replacement" 70
    IFS= read -r protected <"$record" ||
      kaoiro_die "empty $link record before replacement" 70
    cmp -s - "$record" <<EOF || kaoiro_die "invalid $link record" 70
$protected
EOF
    linked_id=${protected#releases/}
    if [ "$linked_id" = "$protected" ] ||
        ! kaoiro_valid_release_id "$linked_id"; then
      kaoiro_die "invalid $link before replacement" 70
    fi
    if [ "$linked_id" = "$id" ]; then
      kaoiro_die "refusing to replace release $id: $link points at it" 78
    fi
  done

  printf '%s: replacing installed release %s\n' "$prog" "$id" >&2
  rm -rf "$target"
  kaoiro_lock_release "$links_lock"
  links_held=no
fi

mv "$tree" "$target"
if [ "$update_owned" = yes ]; then
  kaoiro_lock_release "$update_lock"
  update_owned=no
fi

# Stamp the install time. rename(2) does not touch the directory's own mtime,
# and tar restores the mtime the BUILD host recorded, so without this the
# release dirs carry build times — which do not order installs at all once a
# host installs an older archive after a newer one. Retention (the --keep
# pruning in kaoiro-runner-update.sh) orders by this. It is ordering
# metadata and nothing else: ADR-0053 is explicit that mtime is not evidence
# of what a tree contains, and dist/build-info.json remains the identity.
touch "$target"

printf '%s: installed %s\n' "$prog" "$target" >&2
printf '%s\n' "$id"
