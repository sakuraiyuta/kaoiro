#!/bin/sh
# net.sh <trial folder> <all|api|open|count>: change what the containers of the
# trial can reach, and see from such a container that it holds. Run as root.
# It ends with 1 when a line below is not as expected.
set -u
image=$(sed -n "s/^KAOIRO_RUNNER_IMAGE='\(.*\)'$/\1/p" "$1/kaoiro-trial")
network=kaoiro-trial_default
table=/usr/sbin/iptables
code=0
probe='
const [host, port] = process.argv.slice(1);
const done = text => { console.log(text); process.exit(0); };
const open = () => done("reached");
const client = port === "443"
  ? require("node:tls").connect({ host, port, servername: host }, open)
  : require("node:net").connect({ host, port }, open);
client.on("error", error => done("no, " + (error.code ?? error.message)));
setTimeout(() => done("no, timeout"), 8000);'
see() {
  answer=$(docker run --rm --network "$network" --entrypoint node "$image" \
    -e "$probe" "$2" "$3" 2>&1 | tail -1)
  case "$1:$answer" in
    yes:reached|no:no,*) word='ok  ' ;;
    *) word=FAIL; code=1 ;;
  esac
  echo "$word $4 $2:$3 expected=$1: $answer"
}
rule() {
  "$table" "$@"
  result=$?
  echo "     iptables $* -> $result"
  return "$result"
}
case $2 in
  all)
    rule -F DOCKER-USER
    see yes api.openai.com 443 before
    see yes api.x.ai 443 before
    rule -I DOCKER-USER -m conntrack --ctstate NEW -i br+ ! -o br+ \
      -j REJECT || code=1
    rule -I DOCKER-USER -m conntrack --ctstate NEW -i br+ ! -o br+ \
      -j LOG --log-prefix 'TRIAL-OUT '
    for host in api.openai.com chatgpt.com api.x.ai graph.meta.ai \
      registry.npmjs.org
    do see no "$host" 443 after; done
    [ -z "$(docker ps -q --filter label=com.docker.compose.service=server)" ] ||
      see yes server 4000 after ;;
  api)
    rule -F DOCKER-USER
    see yes api.openai.com 443 before
    see yes api.x.ai 443 before
    for host in openai.com chatgpt.com api.x.ai accounts.x.ai grok.com \
      meta.ai
    do
      rule -I DOCKER-USER -i br+ ! -o br+ -p tcp --dport 443 -m string \
        --algo bm --string "$host" -j REJECT --reject-with tcp-reset || code=1
    done
    rule -I DOCKER-USER -i br+ ! -o br+ -p udp --dport 443 -j REJECT || code=1
    for host in api.openai.com chatgpt.com auth.openai.com api.x.ai \
      cli-chat-proxy.grok.com graph.meta.ai
    do see no "$host" 443 after; done
    for host in registry.npmjs.org x.ai lookaside.facebook.com
    do see yes "$host" 443 after; done ;;
  open) rule -F DOCKER-USER; see yes api.openai.com 443 after ;;
  count) ;;
esac
if [ "$2" = count ]; then
  # Where the containers wanted to go since the last change of the rules.
  dmesg | grep 'TRIAL-' | awk '/TRIAL-MARK/ { n = 0 } /TRIAL-OUT/ { row[n++] = $0 }
    END { for (i = 0; i < n; i++) print row[i] }' |
    sed 's/.* DST=\([^ ]*\).* PROTO=\([^ ]*\).* DPT=\([0-9]*\).*/     to \1 \2 \3/' |
    sort | uniq -c
else
  "$table" -Z DOCKER-USER
  echo TRIAL-MARK > /dev/kmsg
fi
"$table" -nvxL DOCKER-USER
echo "NET-$2 $code"
exit "$code"
