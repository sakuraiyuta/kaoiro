#!/bin/sh
# load.sh <candidate folder>: check it, serve its registry and give the two
# images the names of the published ones, as trial-publication.md says.
set -eu
c=$1
n=0
until docker info > /dev/null 2>&1; do
  n=$((n + 1)); [ $n -lt 60 ] || { echo 'no Docker'; exit 1; }; sleep 1
done
docker version --format 'engine {{.Server.Version}}'
docker compose version
docker info --format 'store {{.Driver}} {{.DriverStatus}}'
sum=$(sha256sum "$c/assets/kaoiro-trial.tar.gz" | cut -d' ' -f1)
server=$(cat "$c/server.digest"); runner=$(cat "$c/runner.digest")
[ "$sum" = "$ARCHIVE" ] && [ "$server" = "$SERVER" ] &&
  [ "$runner" = "$RUNNER" ] || { echo 'not the candidate'; exit 1; }
echo "archive $sum"; echo "server $server"; echo "runner $runner"
mkdir -p /opt/registry && tar -C /opt/registry -xf "$c/registry.tar"
image=docker.io/library/registry@sha256:
image=$image'a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373'
docker run -d --name registry -p 127.0.0.1:5000:5000 \
  -v /opt/registry:/var/lib/registry "$image" > /dev/null 2>&1
n=0
until curl -fs http://127.0.0.1:5000/v2/ > /dev/null; do
  n=$((n + 1)); [ $n -lt 60 ] || { echo 'no registry'; exit 1; }; sleep 1
done
for name in "server@$server" "runner@$runner"; do
  local=127.0.0.1:5000/sakuraiyuta/kaoiro-trial-$name
  public=ghcr.io/sakuraiyuta/kaoiro-trial-$name
  docker pull -q "$local"
  docker tag "$local" "${public%@*}:$VERSION"
  docker image inspect --format '{{.Id}} {{.Architecture}}' "$public"
done
docker rm -f registry > /dev/null
echo LOAD-OK
