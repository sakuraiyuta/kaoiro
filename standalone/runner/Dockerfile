FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git && rm -rf /var/lib/apt/lists/*

RUN --mount=from=deploy,target=/deploy \
    --mount=from=bundle,target=/bundle \
    set -eu; \
    id=$(TAR_OPTIONS=--no-same-owner /deploy/kaoiro-runner-install.sh \
      /bundle/*.tar.gz --install-dir /opt/kaoiro); \
    /deploy/kaoiro-runner-switch.sh "$id" --install-dir /opt/kaoiro; \
    mkdir -m 1777 /state /opt/kaoiro/engines

COPY acquire.mjs acquire-pins.mjs apikey.mjs ask.mjs engines.mjs i18n.mjs \
  notice.mjs screen.mjs state.mjs steps.mjs wizard.mjs standalone-runner \
  /opt/kaoiro/bin/
COPY messages/en.mjs messages/ja.mjs /opt/kaoiro/bin/messages/
# A private build umask can leave the root-owned code at 0600/0700.
RUN chmod -R u=rwX,go=rX /opt/kaoiro/releases /opt/kaoiro/bin
USER node
ENTRYPOINT ["/opt/kaoiro/bin/standalone-runner"]
CMD ["run"]
