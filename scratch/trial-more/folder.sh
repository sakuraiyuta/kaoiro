#!/bin/sh
# folder.sh <make|look|windows|kept> <folder>: the shared folder, seen from the
# distribution and from the container of the runner. Run as its user.
set -u
code=0
need() {
  if [ "$2" = "$3" ]; then echo "ok   $1"; else
    echo "FAIL $1: [$2] and not [$3]"; code=1; fi
}
names() { LC_ALL=C ls -A "$1" | LC_ALL=C sort; }
runner=$(docker ps -q --filter label=com.docker.compose.service=runner \
  --filter label=com.docker.compose.project=kaoiro-trial)
inside() { docker exec "$runner" "$@"; }
case $1 in
  make) mkdir -p "$2"; ls -ld "$2" ;;
  look)
    ls -ld "$2"; findmnt -no FSTYPE,OPTIONS -T "$2"
    need 'the saved folder' "$(cat ~/.kaoiro-trial/workspace)" "$2"
    need 'the mounted folder' "$(docker inspect -f \
      '{{range .Mounts}}{{if eq .Destination "/workspace"}}{{.Source}}{{end}}{{end}}' \
      "$runner")" "$2"
    need 'nothing left of the check' "$(ls -d "$2"/.kaoiro-check.* 2>/dev/null)" ''
    mark=$(date +%s)
    inside sh -c 'mkdir -p "/workspace/作った 箱" &&
      printf "%s\n" "$1" > "/workspace/作った 箱/中の ガ文.txt"' x "$mark"
    need 'read what the container wrote' \
      "$(cat "$2/作った 箱/中の ガ文.txt")" "$mark"
    need 'its owner' "$(stat -c %u "$2/作った 箱/中の ガ文.txt")" "$(id -u)"
    printf 'one\n' > "$2/手元 の文.txt"
    need 'the container reads it' "$(inside cat '/workspace/手元 の文.txt')" one
    inside sh -c 'printf "two\n" >> "/workspace/手元 の文.txt"'
    need 'read what it added' "$(tail -1 "$2/手元 の文.txt")" two
    printf 'x\n' > "$2/消す 物.txt"
    inside sh -c 'mv "/workspace/消す 物.txt" "/workspace/消す 物 2.txt" &&
      rm "/workspace/消す 物 2.txt"'
    need 'renamed and deleted' "$(names "$2" | grep -c 消す)" 0
    need 'the same names' "$(names "$2" | od -An -tx1)" \
      "$(inside sh -c 'LC_ALL=C ls -A /workspace | LC_ALL=C sort' |
        od -An -tx1)"
    names "$2" ;;
  windows)
    need 'the container reads what Windows wrote' \
      "$(inside cat '/workspace/窓 の ガ文.txt' | tr -d '\r')" 'from Windows'
    inside sh -c 'printf "back\n" >> "/workspace/窓 の ガ文.txt"'
    need 'the container adds to it' "$(tail -1 "$2/窓 の ガ文.txt")" back
    need 'the same names' "$(names "$2" | od -An -tx1)" \
      "$(inside sh -c 'LC_ALL=C ls -A /workspace | LC_ALL=C sort' |
        od -An -tx1)" ;;
  kept)
    need 'the files stay' "$(names "$2" | tr '\n' '|')" \
      '作った 箱|手元 の文.txt|窓 の ガ文.txt|'
    need 'no container' "$(docker ps -aq)" ''
    need 'no volume' "$(docker volume ls -q)" ''
    need 'no image' "$(docker image ls -aq)" ''
    need 'no saved state' "$(ls -A ~/.kaoiro-trial)" '' ;;
esac
echo "FOLDER-$1 $code"
exit "$code"
