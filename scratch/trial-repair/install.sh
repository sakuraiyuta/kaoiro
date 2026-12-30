#!/bin/sh
# Throwaway distribution: one user, Docker Engine and a terminal driver.
set -eu
export DEBIAN_FRONTEND=noninteractive
useradd -m -u 1000 -s /bin/bash tester
printf '\n[user]\ndefault=tester\n' >> /etc/wsl.conf
apt-get update -qq
apt-get install -y -qq python3-pexpect sudo curl ca-certificates iptables \
  > /tmp/apt.log 2>&1 || { tail -20 /tmp/apt.log; exit 1; }
echo 'tester ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/tester
curl -fsSL https://get.docker.com -o /tmp/get-docker.sh
sh /tmp/get-docker.sh > /tmp/get-docker.log 2>&1 ||
  { tail -20 /tmp/get-docker.log; exit 1; }
usermod -aG docker tester
echo INSTALL-OK
