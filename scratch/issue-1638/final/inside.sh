#!/bin/sh
# The parts of the final check that run in the distribution.
set -eu
here=$(pwd)
v=2026.12.18.1
case $1 in
  bundle)
    # The launcher under test, with the images of the published version.
    old=$(mktemp -d)
    cd "$old"
    curl -fsSLO "https://github.com/sakuraiyuta/kaoiro/releases/download/trial-v$v/kaoiro-trial-$v.tar.gz"
    echo "6294d5b12692b6b215193b9d88e25e138212e4d8cc5fb9603bc80678e9fda462  kaoiro-trial-$v.tar.gz" |
      sha256sum -c --strict -
    tar -xzf "kaoiro-trial-$v.tar.gz"
    value() { sed -n "s/^$1='\(.*\)'\$/\1/p" kaoiro-trial; }
    mkdir -p "$2"
    sed -e "s|@TRIAL_VERSION@|v$v|" \
      -e "s|@TRIAL_SERVER_IMAGE@|$(value KAOIRO_SERVER_IMAGE)|" \
      -e "s|@TRIAL_RUNNER_IMAGE@|$(value KAOIRO_RUNNER_IMAGE)|" \
      "$here/final/kaoiro-trial" > "$2/kaoiro-trial"
    ! grep -q '@TRIAL_' "$2/kaoiro-trial"
    cp "$here/final/kaoiro-trial-windows.cmd" "$2/"
    # A made-up key and an address that answers nothing stand in for a
    # sign-in, so that the setup ends without an account.
    awk '{ print } /^      KAOIRO_TRIAL_HOST_FOLDER:/ {
      print "      ANTHROPIC_API_KEY: made-up-not-a-secret"
      print "      ANTHROPIC_BASE_URL: http://127.0.0.1:9"
      print "      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: \"1\"" }' \
      "$here/final/compose.yaml" > "$2/compose.yaml"
    diff "$here/final/compose.yaml" "$2/compose.yaml" || :
    (cd "$here/final" && sha256sum kaoiro-trial compose.yaml kaoiro-trial-windows.cmd) ;;
  shim)
    # The published runner image has no "engines" step yet. Skip only that.
    cat > /usr/local/bin/docker <<'SHIM'
#!/bin/sh
for last; do :; done
[ "$last" != engines ] || exit 0
exec /usr/bin/docker "$@"
SHIM
    chmod 755 /usr/local/bin/docker
    command -v docker ;;
  docker-off) systemctl stop docker.socket docker.service; echo stopped ;;
  docker-on) systemctl start docker.socket docker.service; echo started ;;
  left)
    docker ps -a --format 'container {{.Names}}'
    docker volume ls --format 'volume {{.Name}}'
    docker network ls --format 'network {{.Name}}' | grep kaoiro || :
    docker image ls -a --format 'image {{.Repository}}' | grep kaoiro || :
    ls -A ~/.kaoiro-trial ;;
esac
