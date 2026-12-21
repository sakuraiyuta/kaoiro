#!/bin/sh
# Prepare the throwaway distribution: one user and Docker Engine.
set -eu
useradd -m -u 1000 -s /bin/bash tester
printf '\n[user]\ndefault=tester\n' >> /etc/wsl.conf
echo '--- wsl.conf'; cat /etc/wsl.conf
curl -fsSL https://get.docker.com -o /tmp/get-docker.sh
sh /tmp/get-docker.sh > /tmp/get-docker.log 2>&1 || { tail -20 /tmp/get-docker.log; exit 1; }
usermod -aG docker tester
docker version --format 'engine {{.Server.Version}}'
docker info --format 'store {{.Driver}}'
docker compose version
