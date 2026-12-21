#!/bin/sh
# M1: start the published trial, or look at it after the distribution stopped.
set -u
here=$(pwd)
server=kaoiro-trial-server-1
files() {
  # Only a hash of the list of hashes leaves the volume.
  docker run --rm --network none --user 0 --entrypoint sh \
    -v "kaoiro-trial_$1:/s:ro" "$2" -c \
    'cd /s && find . -type f ! -name "*.dets" | sort | while read -r f; do sha256sum "$f"; done' |
    tee "$HOME/m1-$1-$3.list" | sha256sum | cut -c1-12
}
state() {
  docker container inspect "$server" --format \
    'status={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} started={{.State.StartedAt}} finished={{.State.FinishedAt}} error=[{{.State.Error}}]'
}
wait_docker() {
  start=$(date +%s)
  until docker version >/dev/null 2>&1; do
    [ $(($(date +%s) - start)) -lt 90 ] || { echo 'Docker did not come up'; exit 1; }
    sleep 1
  done
  echo "Docker ready after $(($(date +%s) - start)) s, up $(cut -d. -f1 /proc/uptime) s"
}
case $1 in
  start)
    wait_docker
    mkdir -p ~/trial
    cd ~/trial || exit 1
    v=2026.12.18.1
    curl -fsSLO "https://github.com/sakuraiyuta/kaoiro/releases/download/trial-v$v/kaoiro-trial-$v.tar.gz"
    echo "6294d5b12692b6b215193b9d88e25e138212e4d8cc5fb9603bc80678e9fda462  kaoiro-trial-$v.tar.gz" |
      sha256sum -c --strict - && tar -xzf "kaoiro-trial-$v.tar.gz" ;;
  again)
    wait_docker
    echo "before the next start: $(state)"
    cd ~/trial || exit 1 ;;
  hold)
    echo "holding, trial: $(state)"
    read -r _
    exit 0 ;;
esac
python3 "$here/drive.py" || exit 1
echo "after the launcher: $(state)"
docker port "$server" 4000
curl -s -o /dev/null -w 'health from WSL: %{http_code}\n' --max-time 5 http://127.0.0.1:4000/api/health
image=$(docker container inspect "$server" --format '{{.Config.Image}}')
echo "server state (without stores): $(files server-state "$image" "$1")"
echo "runner state: $(files runner-state "$image" "$1")"
if [ "$1" = again ]; then
  for part in server-state runner-state; do
    cmp -s "$HOME/m1-$part-start.list" "$HOME/m1-$part-again.list" &&
      echo "$part files: same as before the stop" || echo "$part files: changed"
  done
fi
docker volume ls --filter name=kaoiro-trial --format '{{.Name}}' | while read -r name; do
  docker volume inspect "$name" --format '{{.Name}} created {{.CreatedAt}}'
done
