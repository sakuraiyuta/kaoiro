#!/bin/sh
# Installs this release's systemd user unit template on a host that already
# runs the release profile (issue #1573). Linux / systemd only.
#
#   kaoiro-runner-unit.sh [--install-dir <dir>] [--service <name>]
#                         [--replace-modified]
#
#   --install-dir  install root (default: per-OS data dir)
#   --service      systemd user unit of the runner (default: kaoiro-runner;
#                  one trailing `.service` is accepted)
#   --replace-modified
#                  replace the unit even when no installed release renders
#                  it — for a unit whose local edits were moved to a drop-in
#
# kaoiro-runner-update.sh runs the CANDIDATE release's copy before it stops
# the runner, so the template and the code that renders it come from the same
# release. An operator runs it by hand for the first rollout of this script,
# after a refusal, or to put back an older release's unit.
#
# ONLY THE MAIN UNIT FILE, ONLY WHERE THE BOOTSTRAP PUTS IT:
# $HOME/.config/systemd/user/<service>.service. Drop-ins under
# <service>.service.d/ are never read or written; host-local settings belong
# there.
#
# A UNIT THIS SCRIPT DID NOT RENDER IS LEFT ALONE. The installed unit has to
# equal, byte for byte, the render of the template of some release installed
# under <install-root>/releases/. Anything else may carry the operator's own
# edits, possibly secrets, so the script refuses (and never prints the file)
# unless --replace-modified is given. Every installed release counts, not only
# `current`: after a rollback, or after an update whose switch failed, the
# unit is the render of a release that is not `current`.
#
# ORDER. Render into a temp file in the unit's own directory and check it;
# back up the installed unit and record its effective values; rename the
# temp file into place; daemon-reload; read the result back. Measured on
# systemd 255 (docs/evidence/deployment/runner-unit-reload.md):
#   * daemon-reload exits 0 even when the new file does not load
#     (LoadState=bad-setting), so its exit status proves nothing alone;
#   * a restart without a reload keeps the OLD settings, so the reload has to
#     come before the update's start;
#   * a backup copied back with `cp -p` keeps its mtime, and systemd then
#     treats the file as unchanged even without a reload.
# When the reload or the read-back fails, the backup is restored in stages,
# each with its own message, and the script exits 70. A signal after the
# rename puts the backup file back (no reload) before exiting.
#
# stdout carries the verified backup path when the unit was replaced, and
# nothing otherwise; kaoiro-runner-update.sh names it in its own failure
# messages.
#
# TEST SEAM. KAOIRO_SYSTEMCTL overrides the systemctl binary, as in
# kaoiro-runner-update.sh. Not for production use.
#
# Exit 0 done or already up to date, 64 bad arguments, 70 a step failed,
# 75 a lock held by another run, 78 refused with nothing changed, 128+n a
# signal.
set -eu

prog=kaoiro-runner-unit
unset CDPATH
# PHYSICAL path, so `current/deploy/...` renders the release `current` names
# at the moment this starts, whatever `current` names later.
deploy_dir=$(cd -P -- "$(dirname -- "$0")" && pwd -P)
# shellcheck source-path=SCRIPTDIR
# shellcheck source=kaoiro-runner-common.sh
. "$deploy_dir/kaoiro-runner-common.sh"

note() {
  printf '%s: %s\n' "$prog" "$1" >&2
}

# ------------------------------------------------------------------ args --

root=
service=kaoiro-runner
replace_modified=no

while [ $# -gt 0 ]; do
  case "$1" in
    --install-dir)
      [ $# -ge 2 ] || kaoiro_die "--install-dir needs a value" 64
      kaoiro_reject_option_like --install-dir "$2"
      root=$2
      shift 2
      ;;
    --service)
      [ $# -ge 2 ] || kaoiro_die "--service needs a value" 64
      service=$2
      shift 2
      ;;
    --replace-modified)
      replace_modified=yes
      shift
      ;;
    -h | --help)
      awk 'NR > 1 && /^set -/ { exit } NR > 1' "$0"
      exit 0
      ;;
    *)
      kaoiro_die "unknown argument: $1" 64
      ;;
  esac
done

# The unit name becomes a file name and a systemctl argument. The glob is
# the guard: it rejects every byte outside the alphabet, newline included,
# so the value is one line before anything else reads it (the same reason
# as kaoiro_valid_release_id). The letters are spelled out because a range
# such as A-Z is locale-dependent in some shells.
base=${service%.service}
case $base in
  '' | [!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789]* | \
    *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.@-]*)
    kaoiro_die "--service must be a unit name made of letters, digits and _.@- that starts with a letter or digit: $service" 64
    ;;
esac
unit_name=$base.service

[ -n "$root" ] || root=$(kaoiro_install_root)
kaoiro_reject_option_like "install root" "$root"
case $root in
  *'
'*) kaoiro_die "install root must not contain a newline: $root" 64 ;;
  /*) ;;
  *) kaoiro_die "install root must be an absolute path: $root" 64 ;;
esac
# ExecStart is compared with "$root/current/" below, so `/a/b/` and `/a/b`
# must mean the same root. `/` alone would leave nothing after stripping.
while :; do
  case $root in
    ?*/) root=${root%/} ;;
    *) break ;;
  esac
done
[ "$root" != / ] || kaoiro_die "install root must not be /" 64

case ${HOME:-} in
  *'
'*) kaoiro_die "HOME must not contain a newline" 78 ;;
  /*) ;;
  *) kaoiro_die "HOME must be set to an absolute path" 78 ;;
esac

# Checked BEFORE the lock: kaoiro_lock_acquire reports any mkdir failure as
# a lock held by another run, which would misdescribe a missing root.
[ -d "$root" ] || kaoiro_die "install root not found: $root" 78
[ -L "$root/current" ] ||
  kaoiro_die "$root/current does not exist; this host does not run the release profile" 78

systemctl_bin="${KAOIRO_SYSTEMCTL:-systemctl}"
command -v "$systemctl_bin" >/dev/null 2>&1 ||
  kaoiro_die "systemctl not found: $systemctl_bin (this script is Linux/systemd only)" 78

unit_dir=$HOME/.config/systemd/user
unit=$unit_dir/$unit_name
template=$deploy_dir/kaoiro-runner.service
lock=$root/.lock.unit

# --------------------------------------------------------------- cleanup --
# Two traps on purpose. EXIT only removes this run's temp files and releases
# the lock it took; it never touches the unit, so a normal `exit 70` after a
# staged restore cannot trigger a second restore. The signal trap restores
# the backup FILE when a signal lands between the rename and a successful
# read-back, then exits 128+n, which runs the EXIT trap.

lock_held=no
new_tmp=
ref_tmp=
restore_tmp=
partial_backup=
backup=
replaced=no
verified=no

# shellcheck disable=SC2317 # both handlers are reached only through `trap`.
on_exit() {
  [ -z "$new_tmp" ] || rm -f -- "$new_tmp"
  [ -z "$ref_tmp" ] || rm -f -- "$ref_tmp"
  [ -z "$restore_tmp" ] || rm -f -- "$restore_tmp"
  [ -z "$partial_backup" ] || rm -f -- "$partial_backup"
  if [ "$lock_held" = yes ]; then
    kaoiro_lock_release "$lock"
  fi
}

# shellcheck disable=SC2317
on_signal() {
  # $1 = signal number
  trap '' HUP INT TERM
  if [ "$replaced" = yes ] && [ "$verified" = no ] && [ -n "$backup" ]; then
    restore_tmp=$unit_dir/.$unit_name.restore.$$
    if cp -p -- "$backup" "$restore_tmp" &&
        cmp -s -- "$backup" "$restore_tmp" &&
        mv -f -- "$restore_tmp" "$unit"; then
      restore_tmp=
      note "interrupted after replacing $unit; the previous unit file is back from $backup, without a daemon-reload"
      note "check: $systemctl_bin --user show $unit_name -p LoadState -p NeedDaemonReload"
    else
      note "interrupted after replacing $unit, and the previous unit file could NOT be put back; restore it from $backup with cp -p and mv, then daemon-reload"
    fi
  fi
  exit $((128 + $1))
}

trap on_exit EXIT
trap 'on_signal 1' HUP
trap 'on_signal 2' INT
trap 'on_signal 15' TERM

# ------------------------------------------------------------ unit state --

# Sets load_state / need_reload / fragment / exec_start from one `show`.
read_unit_state() {
  _state=$("$systemctl_bin" --user show "$unit_name" \
    -p LoadState -p NeedDaemonReload -p FragmentPath -p ExecStart) || return 1
  load_state=$(printf '%s\n' "$_state" | sed -n 's/^LoadState=//p')
  need_reload=$(printf '%s\n' "$_state" | sed -n 's/^NeedDaemonReload=//p')
  fragment=$(printf '%s\n' "$_state" | sed -n 's/^FragmentPath=//p')
  exec_start=$(printf '%s\n' "$_state" | sed -n 's/^ExecStart=//p')
}

# The values this unit sets, plus where they come from. ExecStart is cut at
# its run-time fields (start_time, pid, status...), which change on every
# start and would make two reads of the same configuration differ.
snapshot() {
  _snap=$("$systemctl_bin" --user show "$unit_name" \
    -p LoadState -p FragmentPath -p DropInPaths -p NeedDaemonReload \
    -p ExecStart -p Type -p Restart -p RestartUSec \
    -p RestartPreventExitStatus -p TimeoutStopUSec -p OOMPolicy \
    -p StartLimitIntervalUSec -p StartLimitBurst \
    -p StandardOutput -p StandardError) || return 1
  [ -n "$_snap" ] || return 1
  printf '%s\n' "$_snap" | sed -e 's/ ; start_time=.*$//' | LC_ALL=C sort
}

print_snapshot() {
  # $1 = label, $2 = snapshot
  printf '%s\n' "$2" | sed -e "s|^|$prog: $1: |" >&2
}

# ------------------------------------------------------------------ main --

kaoiro_lock_acquire "$lock"
lock_held=yes

read_unit_state ||
  kaoiro_die "cannot read $unit_name from the user service manager" 70
[ "$load_state" = loaded ] ||
  kaoiro_die "$unit_name is not loaded (LoadState=${load_state:-<none>}); install it with kaoiro-runner-bootstrap.sh first" 78
[ "$need_reload" = no ] ||
  kaoiro_die "$unit_name has changes on disk that are not loaded yet (NeedDaemonReload=${need_reload:-<none>}); check them, run '$systemctl_bin --user daemon-reload', then run this again" 78
[ "$fragment" = "$unit" ] ||
  kaoiro_die "$unit_name is loaded from ${fragment:-<none>}, not $unit; only the unit the bootstrap installs is managed here" 78
if [ -L "$unit" ] || [ ! -f "$unit" ]; then
  kaoiro_die "$unit is not a regular file; only the unit the bootstrap installs is managed here" 78
fi

# --- render: a failure from here to the rename leaves the unit untouched.
new_tmp=$unit_dir/.$unit_name.new.$$
if ! kaoiro_render_systemd_unit "$root" "$template" >"$new_tmp"; then
  kaoiro_die "failed to render $template; $unit is unchanged" 70
fi
[ -s "$new_tmp" ] ||
  kaoiro_die "the render of $template is empty; $unit is unchanged" 70
if LC_ALL=C grep -qE '@@[A-Za-z0-9_]+@@' "$new_tmp"; then
  kaoiro_die "the render of $template still holds a placeholder; $unit is unchanged" 70
fi

if cmp -s -- "$new_tmp" "$unit"; then
  note "$unit is up to date"
  exit 0
fi

# --- local edits.
if [ "$replace_modified" = no ]; then
  ref_tmp=$unit_dir/.$unit_name.ref.$$
  matched=
  for release in "$root"/releases/*; do
    [ -e "$release" ] || continue
    if [ -L "$release" ] || [ ! -d "$release" ]; then
      continue
    fi
    release_id=${release##*/}
    kaoiro_valid_release_id "$release_id" || continue
    ref_template=$release/deploy/kaoiro-runner.service
    if [ -L "$ref_template" ] || [ ! -f "$ref_template" ]; then
      note "release $release_id has no template to compare with; skipped"
      continue
    fi
    if ! kaoiro_render_systemd_unit "$root" "$ref_template" >"$ref_tmp"; then
      note "release $release_id's template could not be rendered; skipped"
      continue
    fi
    if cmp -s -- "$ref_tmp" "$unit"; then
      matched=$release_id
      break
    fi
  done
  rm -f -- "$ref_tmp"
  ref_tmp=
  if [ -z "$matched" ]; then
    note "$unit is not the render of any release installed under $root/releases/, so it may carry local edits; it was left unchanged"
    note "move host-local settings into a drop-in under $unit.d/, compare the unit with $template, then run again with --replace-modified"
    exit 78
  fi
  note "$unit is the render of release $matched"
fi

# --- record and back up.
s0=$(snapshot) ||
  kaoiro_die "cannot read the current values of $unit_name; $unit is unchanged" 70
print_snapshot before "$s0"

backup_dir=$root/unit-backups
# Mode 700: a unit replaced with --replace-modified may hold secrets.
if [ ! -d "$backup_dir" ]; then
  mkdir -m 700 -- "$backup_dir" ||
    kaoiro_die "cannot create $backup_dir; $unit is unchanged" 70
fi
candidate_backup=$backup_dir/$unit_name.$(date -u +%Y%m%dT%H%M%SZ).$$
[ ! -e "$candidate_backup" ] ||
  kaoiro_die "$candidate_backup already exists; $unit is unchanged" 70
partial_backup=$candidate_backup
if ! cp -p -- "$unit" "$candidate_backup" ||
    ! cmp -s -- "$unit" "$candidate_backup"; then
  kaoiro_die "cannot back up $unit; it is unchanged" 70
fi
partial_backup=
backup=$candidate_backup
note "backed up $unit to $backup"

# --- replace. `replaced` is set first: a signal that lands just before the
# rename restores a file that still equals the backup, which is harmless.
replaced=yes
mv -f -- "$new_tmp" "$unit" ||
  kaoiro_die "cannot replace $unit; it is unchanged, backup at $backup" 70
new_tmp=

# --- reload and read back.
failure=
if ! "$systemctl_bin" --user daemon-reload; then
  failure="daemon-reload failed"
elif ! read_unit_state; then
  failure="cannot read $unit_name back"
elif [ "$load_state" != loaded ]; then
  failure="the new unit did not load (LoadState=${load_state:-<none>})"
elif [ "$need_reload" != no ]; then
  failure="the new unit is not the loaded one (NeedDaemonReload=${need_reload:-<none>})"
elif [ "$fragment" != "$unit" ]; then
  failure="$unit_name is now loaded from ${fragment:-<none>}"
else
  case $exec_start in
    *"$root/current/"*) ;;
    *) failure="the new ExecStart does not go through $root/current/" ;;
  esac
fi

if [ -z "$failure" ]; then
  verified=yes
  if s2=$(snapshot); then
    print_snapshot after "$s2"
  else
    note "the new unit is loaded, but its values could not be read for the record"
  fi
  note "replaced $unit; settings that systemd reads at start apply at the next start of $unit_name"
  printf '%s\n' "$backup"
  exit 0
fi

# --- restore, one stage at a time so every outcome gets its own message.
note "refresh failed: $failure; restoring $unit from $backup"
restore_tmp=$unit_dir/.$unit_name.restore.$$
if ! cp -p -- "$backup" "$restore_tmp" ||
    ! cmp -s -- "$backup" "$restore_tmp" ||
    ! mv -f -- "$restore_tmp" "$unit" ||
    ! cmp -s -- "$backup" "$unit"; then
  note "file restore FAILED: $unit may still hold the new render; restore it by hand:"
  note "  cp -p '$backup' '$unit_dir/.$unit_name.manual' && mv '$unit_dir/.$unit_name.manual' '$unit' && $systemctl_bin --user daemon-reload"
  exit 70
fi
restore_tmp=

if ! "$systemctl_bin" --user daemon-reload; then
  note "the previous unit file is restored, but daemon-reload failed: what systemd has loaded is NOT confirmed"
  note "check: $systemctl_bin --user show $unit_name -p LoadState -p NeedDaemonReload -p ExecStart"
  exit 70
fi

if ! s1=$(snapshot) || [ "$s1" != "$s0" ]; then
  [ -z "${s1:-}" ] || print_snapshot "after restore" "$s1"
  note "the previous unit file is restored and reloaded, but its values do NOT match those recorded before the change"
  note "check: $systemctl_bin --user show $unit_name"
  exit 70
fi

note "refresh failed ($failure); the previous unit is restored and loaded"
exit 70
