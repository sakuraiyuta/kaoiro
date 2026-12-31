#!/bin/sh
# runner.sh <trial folder> <stop|block>: stop the runner of a started trial, or
# also let nothing but the server itself reach its port. Run as root. It ends
# with 1 when a line below is not as expected.
set -u
image=$(sed -n "s/^KAOIRO_RUNNER_IMAGE='\(.*\)'$/\1/p" "$1/kaoiro-trial")
code=0
probe='
const done = text => { console.log(text); process.exit(0); };
const client = require("node:net").connect(4000, "server",
  () => done("reached"));
client.on("error", error => done("no, " + (error.code ?? error.message)));
setTimeout(() => done("no, timeout"), 8000);'
see() {
  answer=$(docker run --rm --network kaoiro-trial_default --entrypoint node \
    "$image" -e "$probe" 2>&1 | tail -1)
  case "$1:$answer" in
    yes:reached|no:no,*) word='ok  ' ;;
    *) word=FAIL; code=1 ;;
  esac
  echo "$word $2 server:4000 expected=$1: $answer"
}
docker stop kaoiro-trial-runner-1 || code=1
if [ "$2" = block ]; then
  see yes before
  main=$(docker inspect --format '{{.State.Pid}}' kaoiro-trial-server-1)
  nsenter -t "$main" -n /usr/sbin/iptables -I INPUT ! -i lo -p tcp \
    --dport 4000 -j REJECT --reject-with tcp-reset || code=1
fi
see no now
docker ps -a --format '{{.Names}} {{.Status}}'
exit "$code"
