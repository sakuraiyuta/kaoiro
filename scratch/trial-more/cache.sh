#!/bin/sh
# cache.sh <trial folder> <list|drop|empty|volume|compare|versions> ...: the
# downloaded engines of the trial. Run as the user of the distribution.
set -u
image=$(sed -n "s/^KAOIRO_RUNNER_IMAGE='\(.*\)'$/\1/p" "$1/kaoiro-trial")
volume=kaoiro-trial_engine-cache
code=0
mode=$2
store() {
  docker run --rm --network none --user 0 -v "$volume:/e" --entrypoint sh \
    "$image" -c "$@"
}
case $2 in
  list)
    # One line for each engine: name, inode, time, digest of all its files.
    store 'cd /e && for d in *; do [ -e "$d" ] || continue
      printf "%s %s %s\n" "$d" "$(stat -c "%i %Z" "$d")" \
        "$(cd "$d" && find . -type f | LC_ALL=C sort | tr "\n" "\0" |
          xargs -0 sha256sum | sha256sum | cut -c1-16)"; done' x \
      > "$HOME/cache.$3"
    cat "$HOME/cache.$3"
    store 'du -sm /e/*; ls -A /e' x ;;
  drop) store 'rm -r /e/"$1"-* && ls -A /e' x "$3" || code=1 ;;
  empty)
    store 'find /e -mindepth 1 -delete; ls -A /e | wc -l' x || code=1 ;;
  volume)
    docker container ls -aq \
      --filter label=com.docker.compose.project=kaoiro-trial |
      xargs -r docker container rm || code=1
    docker volume rm "$volume" || code=1 ;;
  compare)
    # compare <before> <after> <engine>=<kept|new|none> ...
    before=$HOME/cache.$3; after=$HOME/cache.$4; shift 4
    for wanted in "$@"; do
      engine=${wanted%=*}
      a=$(grep "^$engine-" "$before"); b=$(grep "^$engine-" "$after")
      same=no
      [ "${a%% *} ${a##* }" != "${b%% *} ${b##* }" ] || same=yes
      if [ -z "$b" ]; then found=none
      elif [ "$a" = "$b" ]; then found=kept
      elif [ "$same" = yes ]; then found=new
      else found='other files'; fi
      if [ "$found" = "${wanted#*=}" ]; then echo "ok   $engine $found"
      else echo "FAIL $engine $found and not ${wanted#*=}"; code=1; fi
    done ;;
  versions)
    for engine in codex grok; do
      # Without a network, so this shows that nothing is missing.
      answer=$(docker run --rm --network none --user "$(id -u):$(id -g)" \
        -v "$volume:/opt/kaoiro/engines" -v kaoiro-trial_runner-state:/state \
        "$image" cli "$engine" --version 2>&1 | tail -1)
      case $answer in
        *[0-9].[0-9]*) echo "ok   $engine runs: $answer" ;;
        *) echo "FAIL $engine: $answer"; code=1 ;;
      esac
    done ;;
esac
echo "CACHE-$mode $code"
exit "$code"
