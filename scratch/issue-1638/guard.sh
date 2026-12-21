#!/bin/sh
# M4: the check proposed in the design, on real Windows drives.
windows_private() (
  for profile in "$1" "$1"/* "$1"/Users/* "$1"/*/Users/*; do
    [ ! -d "$profile/AppData/Local" ] || return 0
  done
  dir=$1
  while [ -n "$dir" ]; do
    parent=${dir%/*}
    for name in .ssh .docker; do
      [ "$dir" -ef "$parent/$name" ] && [ -d "$parent/AppData/Local" ] &&
        return 0
    done
    dir=$parent
  done
  return 1
)
check() {
  want=$1
  if ! real=$(cd -P "$2" 2>/dev/null && pwd -P); then
    echo "-- cannot enter: $2"
    return
  fi
  start=$(date +%s%N)
  if windows_private "$real"; then got=refuse; else got=allow; fi
  ms=$((($(date +%s%N) - start) / 1000000))
  mark=ok
  [ "$got" = "$want" ] || mark=DIFFERENT
  echo "$mark want=$want got=$got ms=$ms $2 -> $real"
}
home=$USERPROFILE
upper=$(printf '%s' "$home" | tr '[:lower:]' '[:upper:]' | sed 's#^/MNT/C#/mnt/c#')
echo "profile: $home"; grep -E ' /mnt/' /proc/mounts | cut -d' ' -f2-3
echo '--- refuse'
for d in /mnt/c /mnt/c /mnt/c/Users "$home" "$upper" /mnt "$home/.ssh" \
  "$home/.SSH" "$home/.ssh/keys" "$home/.docker" /mnt/c/links/junction \
  /mnt/c/links/dirlink /mnt/c/Users/Default; do check refuse "$d"; done
echo '--- allow'
for d in "$home/Documents/kaoiro ws" /mnt/c/probe/plain /mnt/c/Users/Public \
  /mnt/c/Windows "$HOME"; do check allow "$d"; done
echo '--- a folder that contains a link to a profile'
check refuse /mnt/c/links
echo '--- known gap'
check refuse /mnt/c/relocated
echo '--- same file test'
[ "$home/.ssh" -ef "$home/.SSH" ] && echo 'case variant: same' || echo 'case variant: not the same'
[ "$home" -ef /mnt/c/links/junction ] && echo 'junction: same' || echo 'junction: not the same'
ls -ld /mnt/c/links/junction /mnt/c/links/dirlink
echo '--- owner checks of the launcher'
d="$home/Documents/kaoiro ws"
[ -O "$d" ] && echo owned; [ -r "$d" ] && [ -w "$d" ] && [ -x "$d" ] && echo rwx
