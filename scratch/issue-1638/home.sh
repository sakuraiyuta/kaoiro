#!/bin/sh
# M4b: ask Windows for the profile folder, then use the launcher's own checks.
here=$(pwd)
launcher=$here/../../standalone/kaoiro-trial
work=$(mktemp -d) || exit 1
trap 'rm -r "$work"' EXIT
hex() { od -An -v -tx1 | tr -d ' \n'; }
now() { echo $(($(date +%s%N) / 1000000)); }
ps_utf8='[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false; '
ps_env="$ps_utf8"'[Console]::Out.Write($env:USERPROFILE)'
ps_known="$ps_utf8"'[Console]::Out.Write([Environment]::GetFolderPath("UserProfile"))'
win_ps() { powershell.exe -NoProfile -NonInteractive -Command "$1"; }
# Show the exit code, the time and the raw bytes of one way to ask.
ask() {
  label=$1
  shift
  start=$(now)
  "$@" </dev/null >"$work/out" 2>"$work/err"
  code=$?
  echo "-- $label: exit=$code ms=$(($(now) - start))"
  echo "   out: $(head -c 200 "$work/out" | hex)"
  [ ! -s "$work/err" ] || echo "   err: $(head -c 200 "$work/err" | hex)"
}
# The shape the design would use: no answer means "cannot tell".
windows_home() {
  answer=$(win_ps "$ps_env" </dev/null 2>/dev/null) && [ -n "$answer" ] || return 1
  answer=$(wslpath -u "$answer" 2>/dev/null) || return 1
  physical "$answer" 2>/dev/null
}
ways() {
  for folder in "$HOME" /mnt/c/probe; do
    cd "$folder" || continue
    echo "from $folder"
    ask 'PowerShell, environment, UTF-8' win_ps "$ps_env"
    ask 'PowerShell, known folder, UTF-8' win_ps "$ps_known"
    ask 'PowerShell, environment, default encoding' win_ps '$env:USERPROFILE'
    ask 'cmd' cmd.exe /d /c 'echo %USERPROFILE%'
    ask 'cmd /u' cmd.exe /d /u /c 'echo %USERPROFILE%'
    ask 'cmd, code page 65001' cmd.exe /d /c 'chcp 65001 >nul & echo %USERPROFILE%'
  done
  cd "$here" || exit 1
  start=$(now)
  result=$(windows_home)
  echo "windows_home: exit=$? ms=$(($(now) - start)) $(printf '%s' "$result" | hex)"
}
eval "$(sed -n '/^physical() /p;/^contains() {/,/^}/p;/^protected_path() (/,/^)/p' "$launcher")"
# The two rules of protected_workspace that concern the home folder.
private() {
  contains "$1" "$profile" && return 0
  for item in "$profile/.ssh" "$profile/.docker"; do
    result=0
    protected_path "$1" "$item" || result=$?
    [ "$result" = 1 ] || return "$result"
  done
  return 1
}
check() {
  want=$1
  if ! real=$(physical "$2" 2>/dev/null); then echo "-- cannot enter: $2"; return; fi
  start=$(now)
  private "$real"
  case $? in 0) got=refuse ;; 1) got=allow ;; *) got=unresolved ;; esac
  ms=$(($(now) - start))
  mark=ok
  [ "$got" = "$want" ] || mark=DIFFERENT
  echo "$mark want=$want got=$got ms=$ms $2 -> $real"
}
all() { want=$1; shift; for d in "$@"; do check "$want" "$d"; done; }
case $1 in
  ways) ways ;;
  checks)
    for name in physical contains protected_path; do
      echo "from the launcher: $(command -v "$name")"
    done
    profile=$(windows_home) || { echo 'no answer from Windows'; exit 1; }
    asked=$profile
    upper=$(printf '%s' "$profile" | tr '[:lower:]' '[:upper:]' | sed 's#^/MNT/C#/mnt/c#')
    echo "profile: $profile"
    echo '--- the profile of this account'
    all refuse / /mnt /mnt/c /mnt/c/Users "$profile" "$upper" "$profile/.ssh" \
      "$profile/.SSH" "$profile/.ssh/keys" "$profile/.docker" \
      /mnt/c/links/junction /mnt/c/links/dirlink /mnt/c/links/junction/.ssh
    all allow "$profile/Documents/kaoiro ws" /mnt/c/probe/plain /mnt/c/links \
      /mnt/c/Users/Public /mnt/c/Users/Default "$HOME"
    echo '--- gap 1: a profile that was moved'
    profile=/mnt/c/relocated/profiles/me
    all refuse /mnt/c/relocated /mnt/c/relocated/profiles /mnt/c "$profile"
    all allow /mnt/c/probe/plain "$asked/Documents/kaoiro ws"
    echo '--- gap 2: .ssh or .docker is a link into the shared folder'
    for name in junction dirlink relative chain; do
      profile=/mnt/c/linked/$name
      echo "$name: $(readlink "$profile/.ssh")"
      all refuse "/mnt/c/shared/$name" "/mnt/c/shared/$name/keys"
      all allow /mnt/c/probe/plain
    done
    profile=/mnt/c/linked/drive
    echo "another drive: $(readlink "$profile/.ssh")"
    all refuse /mnt/d/kaoiro-1638 /mnt/d/kaoiro-1638/keys /mnt/d
    profile=/mnt/d/profiles/me
    all refuse /mnt/d /mnt/d/profiles
    all allow /mnt/d/kaoiro-1638 /mnt/c
    echo '--- links that cannot be followed'
    for name in dangling loop; do
      profile=/mnt/c/linked/$name
      echo "$name: $(readlink "$profile/.ssh")"
      want=allow
      [ "$name" = dangling ] || want=unresolved
      all "$want" /mnt/c/probe/plain
    done
    echo '--- which side a folder is on'
    for d in "$HOME" / /mnt /tmp /mnt/c /mnt/c/probe/plain /mnt/c/links/junction /mnt/wsl; do
      start=$(now)
      windows=$(wslpath -w "$d" 2>&1)
      printf '%s\n' "$d: wslpath -w exit=$? ms=$(($(now) - start)) [$windows]" \
        "  df: $(df -P "$d" 2>/dev/null | sed -n 2p)"
    done ;;
  failures)
    echo "--- interop $2"
    ask 'PowerShell, environment, UTF-8' win_ps "$ps_env"
    result=$(windows_home)
    echo "windows_home: exit=$? [$result]"
    translated=$(wslpath -w /mnt/c 2>&1)
    printf '%s\n' "wslpath -w /mnt/c: exit=$? [$translated]"
    if [ "$2" = on ]; then
      echo '--- no Windows folders in PATH'
      (PATH=/usr/bin:/bin; ask PowerShell win_ps "$ps_env"; windows_home; echo "windows_home: exit=$?")
      echo '--- WSL_INTEROP is not set'
      (unset WSL_INTEROP; ask PowerShell win_ps "$ps_env")
      echo '--- a constrained PowerShell'
      ask PowerShell win_ps '$ExecutionContext.SessionState.LanguageMode = "ConstrainedLanguage"; '"$ps_env"
      echo '--- a path that WSL cannot translate'
      for path in 'Q:\nowhere\me' '\\nosuchserver\share\me' ''; do
        translated=$(wslpath -u "$path" 2>&1)
        printf '%s\n' "[$path]: exit=$? [$translated]"
      done
    fi ;;
  locale)
    export LC_ALL=C
    profile=$(windows_home) || { echo 'no answer from Windows'; exit 1; }
    printf 'profile: '; printf '%s' "$profile" | hex; echo
    for d in "$profile" "$profile"/Documents/*; do
      translated=$(wslpath -w "$d")
      printf 'wslpath -w: exit=%s ' "$?"; printf '%s' "$translated" | hex; echo
    done
    all refuse "$profile" "$profile/.ssh"
    all allow "$profile"/Documents/* ;;
  interop-off) printf '\n[interop]\nenabled=false\n' >> /etc/wsl.conf ;;
  interop-on) sed -i '/^\[interop\]/,$d' /etc/wsl.conf ;;
esac
